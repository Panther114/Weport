#!/usr/bin/env node
/**
 * Write compatibility check of the v2 engine against the legacy engine.
 *
 * On a fresh synthetic account the v2 engine performs every write operation
 * (anti-recall and Moments protection, a simulated recall, message edit and
 * delete, Moments delete, mark-read). Afterwards every database must pass
 * `PRAGMA integrity_check`, and the legacy engine (tag pre-mit-baseline, run
 * from the oracle worktree) must open the account, read the changed data and
 * recognise the protection that v2 installed. This is the evidence that v2
 * writes leave databases that WeChat-compatible readers still accept.
 *
 * Usage: node scripts/engine/write-compat.mjs
 * Requires the oracle worktree (.cache/oracle-src, see differential-testing.md).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { LegacyOracle } from './legacy-oracle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
// UTC: the legacy DLL's C runtime cannot parse IANA names such as
// Asia/Shanghai and silently uses UTC, while Node honours them; UTC is the one
// zone both engines read the same way.
process.env.TZ = 'UTC'
const Database = createRequire(path.join(ROOT, 'package.json'))('better-sqlite3-multiple-ciphers')

const buildDir = path.join(ROOT, '.cache', 'engine-build')
const external = ['better-sqlite3-multiple-ciphers', 'electron']
await build({
  stdin: {
    contents: `export * from './electron/engine/testing/fixture/builder'; export * from './electron/engine/testing/fixture/defaultAccount'; export { createEngine } from './electron/engine/core/createEngine'; export { messageTableName } from './electron/engine/domains/messageTables'`,
    resolveDir: ROOT, loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: path.join(buildDir, 'write-compat.cjs'), logLevel: 'silent', external,
  define: { __dirname: JSON.stringify(path.join(ROOT, 'electron', 'engine', 'testing', 'fixture')) },
})
const v2 = await import(pathToFileURL(path.join(buildDir, 'write-compat.cjs')).href + `?t=${Date.now()}`)

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'weport-write-compat-'))
const failures = []
const check = (label, condition, detail = '') => {
  console.log(`${condition ? 'PASS' : 'FAIL'} ${label}${detail && !condition ? ` — ${detail}` : ''}`)
  if (!condition) failures.push(label)
}

function openRaw(file, key) {
  const db = new Database(file)
  db.pragma(`cipher='sqlcipher'`)
  db.pragma('legacy=4')
  db.pragma(`hexkey='${key}'`)
  db.defaultSafeIntegers(true)
  return db
}

function databases(dir) {
  const found = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) found.push(...databases(file))
    else if (entry.name.endsWith('.db')) found.push(file)
  }
  return found
}

try {
  const spec = v2.defaultFixtureAccount()
  const built = v2.buildFixtureAccount(path.join(scratch, 'wechat'), spec)
  const sessions = [v2.ALICE, v2.BOB, v2.GROUP]
  const call = (engine, name, ...args) => engine.resolve(name)(...args)

  // ---- v2 writes
  const engine = v2.createEngine()
  await engine.open(built.accountDir, built.key)
  check('v2 installs anti-recall', (await call(engine, 'installMessageAntiRevokeTriggers', sessions)).success)
  check('v2 installs Moments protection', (await call(engine, 'installSnsBlockDeleteTrigger')).success)
  const zstdRow = Object.values(spec.chats.find((chat) => chat.username === v2.ALICE).shards).flat().find((m) => m.localId === 3)
  check('v2 edits a compressed message', (await call(engine, 'updateMessage', v2.ALICE, 3, zstdRow.createTime, 'Edited by v2.')).success)
  check('v2 deletes a message', (await call(engine, 'deleteMessage', v2.BOB, 2, 0)).success)
  check('v2 deletes a protected Moments post', (await call(engine, 'deleteSnsPost', String(spec.moments[1].tid))).success)
  check('v2 marks sessions read', (await call(engine, 'markAllSessionsRead')).success)
  await engine.close()

  // ---- a recall performed the way WeChat does it
  const bobShard = path.join(built.storageDir, 'message', 'message_0.db')
  const bobTable = v2.messageTableName(v2.BOB)
  const raw = openRaw(bobShard, built.key)
  const now = Math.floor(Date.now() / 1000)
  const insert = raw.prepare(`INSERT INTO "${bobTable}" (server_id, local_type, sort_seq, real_sender_id, create_time, status, message_content, WCDB_CT_message_content) VALUES (?, ?, ?, 2, ?, 3, ?, 0)`)
  const recalled = insert.run(9100000000000000001n, 1n, BigInt(now) * 1000n, BigInt(now), 'Recalled text kept by v2.')
  raw.prepare(`DELETE FROM "${bobTable}" WHERE local_id = ?`).run(recalled.lastInsertRowid)
  insert.run(9100000000000000001n, 10000n, BigInt(now) * 1000n + 1n, BigInt(now), 'Bob recalled a message')
  const kept = raw.prepare(`SELECT message_content FROM "${bobTable}" WHERE server_id = ? ORDER BY local_id`).pluck().all(9100000000000000001n)
  check('recall keeps the message and adds a marker', kept.length === 2 && kept[0] === 'Recalled text kept by v2.', JSON.stringify(kept))
  raw.close()

  // ---- integrity of every database
  for (const file of databases(built.storageDir)) {
    const db = openRaw(file, built.key)
    const result = db.pragma('integrity_check', { simple: true })
    db.close()
    check(`integrity ${path.relative(built.storageDir, file).replace(/\\/g, '/')}`, result === 'ok', String(result))
  }

  // ---- the legacy engine reads the result
  const oracle = new LegacyOracle({ timeoutMs: 60_000 })
  await oracle.start()
  try {
    check('legacy opens the account', (await oracle.call('open', { accountDir: built.accountDir, hexKey: built.key })) === true)
    const triggers = await oracle.call('checkMessageAntiRevokeTriggers', { sessionIds: sessions })
    check('legacy sees v2 anti-recall', triggers.success && triggers.rows.every((row) => row.installed === true), JSON.stringify(triggers))
    const sns = await oracle.call('checkSnsBlockDeleteTrigger', {})
    check('legacy sees v2 Moments protection', sns.installed === true, JSON.stringify(sns))
    const edited = await oracle.call('getMessageById', { sessionId: v2.ALICE, localId: 3 })
    check('legacy reads the edited message', edited.message?.message_content === 'Edited by v2.', JSON.stringify(edited).slice(0, 300))
    const bobCount = await oracle.call('getMessageCount', { sessionId: v2.BOB })
    check('legacy counts after delete and recall', bobCount.count === 12, JSON.stringify(bobCount))
    const sessionsResult = await oracle.call('getSessions', {})
    check('legacy reads sessions', sessionsResult.success && sessionsResult.sessions.every((s) => s.unread_count === '0'))
    const timeline = await oracle.call('getSnsTimeline', { limit: 20, offset: 0, usernames: [], keyword: '', startTime: 0, endTime: 0 })
    check('legacy reads Moments', timeline.success && timeline.timeline.length === 2, JSON.stringify(timeline).slice(0, 200))
    const removed = await oracle.call('uninstallMessageAntiRevokeTriggers', { sessionIds: sessions })
    check('legacy removes v2 anti-recall', removed.success, JSON.stringify(removed))
  } finally {
    await oracle.stop()
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall write compatibility checks passed')
process.exit(failures.length ? 1 : 0)
