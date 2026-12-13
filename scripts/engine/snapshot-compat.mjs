#!/usr/bin/env node
/**
 * Backup snapshot compatibility of the v2 engine with the legacy engine.
 *
 * On a synthetic account both engines export the same tables. The files must be
 * byte-identical: the fixture holds no REAL values, the one place where v2
 * deliberately prints more digits. Then each engine restores the other
 * engine's files into new tables (the restore path of backupService), and every
 * restored table must equal its source row for row. Last, the legacy engine's
 * answers to unusual inputs are printed next to the v2 answers.
 *
 * Usage: node scripts/engine/snapshot-compat.mjs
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
await build({
  stdin: {
    contents: `export * from './electron/engine/testing/fixture/builder'; export * from './electron/engine/testing/fixture/defaultAccount'; export { createEngine } from './electron/engine/core/createEngine'; export { messageTableName } from './electron/engine/domains/messageTables'`,
    resolveDir: ROOT, loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: path.join(buildDir, 'snapshot-compat.cjs'), logLevel: 'silent',
  external: ['better-sqlite3-multiple-ciphers', 'electron'],
  define: { __dirname: JSON.stringify(path.join(ROOT, 'electron', 'engine', 'testing', 'fixture')) },
})
const v2 = await import(pathToFileURL(path.join(buildDir, 'snapshot-compat.cjs')).href + `?t=${Date.now()}`)

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'weport-snapshot-compat-'))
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

try {
  const built = v2.buildFixtureAccount(path.join(scratch, 'wechat'), v2.defaultFixtureAccount())
  const db = (relative) => path.join(built.storageDir, ...relative.split('/'))
  const jobs = [
    ['contact', 'contact/contact.db', 'contact'],
    ['contact', 'contact/contact.db', 'chat_room'],
    ['contact', 'contact/contact.db', 'chatroom_member'],
    ['contact', 'contact/contact.db', 'name2id'],
    ['session', 'session/session.db', 'SessionTable'],
    ['message', 'message/message_0.db', v2.messageTableName(v2.BOB)],
    ['message', 'message/message_1.db', v2.messageTableName(v2.ALICE)],
    ['message', 'message/message_1.db', 'Name2Id'],
    ['media', 'message/media_0.db', 'VoiceInfo'],
    ['sns', 'sns/sns.db', 'SnsTimeLine'],
    ['hardlink', 'hardlink/hardlink.db', 'image_hardlink_info_v4'],
  ]
  const legacyDir = path.join(scratch, 'legacy')
  const v2Dir = path.join(scratch, 'v2')
  fs.mkdirSync(legacyDir)
  fs.mkdirSync(v2Dir)
  // The database is part of the name: Windows file names ignore case (name2id vs Name2Id).
  const fileName = (job) => `${job[1].replace(/[\\/.]/g, '_')}-${job[2]}.wfsnap`

  const schemaOf = (job, newName) => {
    const raw = openRaw(db(job[1]), built.key)
    const sql = raw.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).pluck().get(job[2])
    raw.close()
    return String(sql).replace(/^(\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?)("[^"]+"|`[^`]+`|\[[^\]]+\]|[^\s(]+)/i, `$1"${newName}"`)
  }
  const sameRows = (job, restored) => {
    const raw = openRaw(db(job[1]), built.key)
    try {
      const a = raw.prepare(`SELECT count(*) FROM (SELECT * FROM "${job[2]}" EXCEPT SELECT * FROM "${restored}")`).pluck().get()
      const b = raw.prepare(`SELECT count(*) FROM (SELECT * FROM "${restored}" EXCEPT SELECT * FROM "${job[2]}")`).pluck().get()
      const n = raw.prepare(`SELECT count(*) FROM "${restored}"`).pluck().get()
      const m = raw.prepare(`SELECT count(*) FROM "${job[2]}"`).pluck().get()
      return a === 0n && b === 0n && n === m
    } finally {
      raw.close()
    }
  }

  // ---- exports
  const oracle = new LegacyOracle({ timeoutMs: 60_000 })
  await oracle.start()
  const engine = v2.createEngine()
  try {
    await oracle.call('open', { accountDir: built.accountDir, hexKey: built.key })
    await engine.open(built.accountDir, built.key)
    const call = (name, ...args) => engine.resolve(name)(...args)
    for (const job of jobs) {
      const [kind, relative, table] = job
      const legacy = await oracle.call('exportTableSnapshot', { kind, dbPath: db(relative), tableName: table, outputPath: path.join(legacyDir, fileName(job)) })
      const mine = await call('exportTableSnapshot', kind, db(relative), table, path.join(v2Dir, fileName(job)))
      check(`export ${table}: same result`, JSON.stringify(legacy) === JSON.stringify(mine), `${JSON.stringify(legacy)} vs ${JSON.stringify(mine)}`)
      const same = fs.readFileSync(path.join(legacyDir, fileName(job))).equals(fs.readFileSync(path.join(v2Dir, fileName(job))))
      check(`export ${table}: same bytes`, same)
    }

    // ---- cross restores
    for (const job of jobs) {
      const [kind, relative, table] = job
      const byV2 = `${table}_v2restore`
      const restoredV2 = await call('importTableSnapshotWithSchema', kind, db(relative), byV2, path.join(legacyDir, fileName(job)), schemaOf(job, byV2))
      const byLegacy = `${table}_legacyrestore`
      const restoredLegacy = await oracle.call('importTableSnapshotWithSchema', { kind, dbPath: db(relative), tableName: byLegacy, inputPath: path.join(v2Dir, fileName(job)), createTableSql: schemaOf(job, byLegacy) })
      check(`restore ${table}: same result`, JSON.stringify(restoredV2) === JSON.stringify(restoredLegacy), `${JSON.stringify(restoredV2)} vs ${JSON.stringify(restoredLegacy)}`)
      check(`restore ${table}: v2 restores legacy file`, sameRows(job, byV2))
      check(`restore ${table}: legacy restores v2 file`, sameRows(job, byLegacy))
      const again = await call('importTableSnapshot', kind, db(relative), byV2, path.join(legacyDir, fileName(job)))
      const legacyAgain = await oracle.call('importTableSnapshot', { kind, dbPath: db(relative), tableName: byLegacy, inputPath: path.join(v2Dir, fileName(job)) })
      check(`restore ${table}: repeat is ignored`, JSON.stringify(again) === JSON.stringify(legacyAgain), `${JSON.stringify(again)} vs ${JSON.stringify(legacyAgain)}`)
    }

    // ---- unusual inputs (informational)
    const missingDb = path.join(built.storageDir, 'message', 'message_9.db')
    const snap = path.join(legacyDir, fileName(jobs[0]))
    const cases = [
      ['v2 import into a missing database', 'importTableSnapshotWithSchema', { kind: 'message', dbPath: path.join(built.storageDir, 'message', 'message_8.db'), tableName: 'contact_x', inputPath: snap, createTableSql: schemaOf(jobs[0], 'contact_x') }, true],
      ['import into a missing database', 'importTableSnapshotWithSchema', { kind: 'message', dbPath: missingDb, tableName: 'contact_x', inputPath: snap, createTableSql: schemaOf(jobs[0], 'contact_x') }],
      ['export to a missing directory', 'exportTableSnapshot', { kind: 'contact', dbPath: db('contact/contact.db'), tableName: 'contact', outputPath: path.join(scratch, 'none', 'x.wfsnap') }],
      ['export with an unknown kind', 'exportTableSnapshot', { kind: 'head_image', dbPath: db('head_image/head_image.db'), tableName: 'head_image', outputPath: path.join(scratch, 'head.wfsnap') }],
      ['export of a missing table', 'exportTableSnapshot', { kind: 'contact', dbPath: db('contact/contact.db'), tableName: 'nope', outputPath: path.join(scratch, 'nope.wfsnap') }],
      ['two statements as schema', 'importTableSnapshotWithSchema', { kind: 'contact', dbPath: db('contact/contact.db'), tableName: 'evil', inputPath: snap, createTableSql: 'CREATE TABLE evil (a); CREATE TABLE evil2 (b)' }],
    ]
    for (const [label, type, payload, v2First] of cases) {
      const mine0 = v2First ? await call(type, ...Object.values(payload)) : null
      const legacy = await oracle.call(type, payload)
      const mine = v2First ? mine0 : await call(type, ...Object.values(payload))
      console.log(`INFO ${label}\n     legacy ${JSON.stringify(legacy)}\n     v2     ${JSON.stringify(mine)}`)
    }
    const created = openRaw(path.join(built.storageDir, 'message', 'message_8.db'), built.key)
    check('v2-created database is encrypted with the account key', created.prepare('SELECT count(*) FROM contact_x').pluck().get() === 6n)
    created.close()
    const plain = fs.readFileSync(path.join(built.storageDir, 'message', 'message_8.db')).subarray(0, 16).toString('latin1')
    check('v2-created database has no plain SQLite header', !plain.startsWith('SQLite format 3'))
    console.log(`INFO legacy created message_9.db: ${fs.existsSync(missingDb)}; evil2 exists: ${JSON.stringify(await oracle.call('listTables', { kind: 'contact', dbPath: db('contact/contact.db') }))}`)
  } finally {
    await engine.close()
    await oracle.stop()
  }
} finally {
  await new Promise((resolve) => setTimeout(resolve, 1000))
  fs.rmSync(scratch, { recursive: true, force: true })
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall snapshot compatibility checks passed')
process.exit(failures.length ? 1 : 0)
