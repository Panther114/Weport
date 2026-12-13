// Live write acceptance against the running WeChat client.
//
// Opens the live account (not a copy) with the v2 engine and the legacy
// oracle and compares their anti-recall and Moments trigger checks. It then
// snapshots the affected databases, installs and removes anti-recall
// protection on the least recently active unprotected chat, and does the same
// for the Moments trigger when the user has not installed it. Both engines must
// see each state, and the schema must return to its previous state apart from
// the cache table and index that uninstall keeps by design.
//
// The script never sends messages, never marks chats read and never edits or
// deletes messages: those writes are verified on copies (write-compat.mjs).
// Output is counts and pass/fail lines only. Snapshots are removed after a
// pass and kept under .cache/live-snapshots after a failure.
//
// Usage: npm run engine:live-writes
import { build } from 'esbuild'
import { execSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { LegacyOracle } from './legacy-oracle.mjs'
import { findAccountDir, readBridgeInput } from './real-profile.mjs'
const ROOT = path.resolve(import.meta.dirname, '..', '..')
delete process.env.TZ
const buildDir = path.join(ROOT, '.cache', 'engine-build')
await build({
  stdin: { contents: `export { createEngine } from './electron/engine/core/createEngine'; export { dispatch } from './electron/engine/host/dispatch'; export { createSnapshot } from './electron/services/snapshotService'`, resolveDir: ROOT, loader: 'ts' },
  bundle: true, platform: 'node', format: 'cjs', outfile: path.join(buildDir, 'live-writes.cjs'), logLevel: 'silent', external: ['better-sqlite3-multiple-ciphers', 'electron'],
})
const v2 = await import(pathToFileURL(path.join(buildDir, 'live-writes.cjs')).href + `?t=${Date.now()}`)
const input = readBridgeInput()
const accountDir = findAccountDir(input.dbPath, input.wxid)
const log = (...a) => console.log('[live]', ...a)
const weixin = () => (execSync('tasklist /FI "IMAGENAME eq Weixin.exe" /NH', { encoding: 'utf8' }).match(/Weixin\.exe/g) || []).length
const engine = v2.createEngine()
const call = async (type, payload = {}) => { const r = await v2.dispatch(engine, type, payload); if (r.error) throw new Error(`${type}: ${r.error}`); return r.result }
const oracle = new LegacyOracle({ timeoutMs: 300000 })
const fingerprint = async (dbPath) => {
  const r = await call('execQuery', { kind: 'message', path: dbPath, sql: "SELECT type, name, sql FROM sqlite_master ORDER BY type, name" })
  const rows = r.rows || r.data || []
  return new Map(rows.map((row) => [`${row.type}:${row.name}`, crypto.createHash('sha1').update(String(row.sql ?? '')).digest('hex')]))
}
const diffSchema = (a, b) => {
  const mask = (s) => s.replace(/[0-9a-f]{32}/g, '<md5>')
  const added = [...b.keys()].filter((k) => !a.has(k)).map(mask)
  const removed = [...a.keys()].filter((k) => !b.has(k)).map(mask)
  const changed = [...a.keys()].filter((k) => b.has(k) && a.get(k) !== b.get(k)).map(mask)
  return { added, removed, changed }
}
const snapshots = []
let ok = true
const expect = (label, cond) => { log(`${cond ? 'PASS' : 'FAIL'} ${label}`); if (!cond) ok = false }
try {
  const wx0 = weixin()
  log('Weixin processes', wx0)
  await oracle.start()
  expect('legacy open', (await oracle.call('open', { accountDir, hexKey: input.key })) === true)
  expect('v2 open', (await call('open', { accountDir, hexKey: input.key })) === true)

  const sessions = (await call('getSessions')).sessions
  const ids = sessions.map((s) => s.username).filter(Boolean)
  const t0 = Date.now(); const checkV2 = await call('checkMessageAntiRevokeTriggers', { sessionIds: ids }); const v2Ms = Date.now() - t0
  const t1 = Date.now(); const checkLegacy = await oracle.call('checkMessageAntiRevokeTriggers', { sessionIds: ids }); const legacyMs = Date.now() - t1
  const key = (rows) => new Map(rows.map((r) => [r.sessionId, `${r.success}/${r.installed}`]))
  const kv = key(checkV2.rows), kl = key(checkLegacy.rows)
  const mismatch = ids.filter((id) => kv.get(id) !== kl.get(id)).length
  const installed = checkV2.rows.filter((r) => r.installed).length
  log(`anti-recall check: ${ids.length} chats, ${installed} protected, ${mismatch} disagree (v2 ${v2Ms} ms, legacy ${legacyMs} ms)`)
  expect('anti-recall check agrees for every chat', mismatch === 0)
  const snsV2 = await call('checkSnsBlockDeleteTrigger'), snsLegacy = await oracle.call('checkSnsBlockDeleteTrigger')
  log(`moments trigger: v2 ${snsV2.installed}, legacy ${snsLegacy.installed}`)
  expect('moments check agrees', snsV2.installed === snsLegacy.installed && snsV2.success === snsLegacy.success)

  // ---- anti-recall on one dormant, unprotected chat
  const candidates = sessions
    .filter((s) => kv.get(s.username) === 'true/false' && Number(s.last_timestamp) > 0)
    .sort((a, b) => Number(a.last_timestamp) - Number(b.last_timestamp))
  let target = null, tables = []
  for (const s of candidates) {
    const t = await call('getMessageTables', { sessionId: s.username })
    if (t.success && t.tables?.length) { target = s.username; tables = t.tables; break }
  }
  if (!target) throw new Error('no dormant unprotected chat with tables')
  const shards = [...new Set(tables.map((t) => t.db_path))]
  const ageDays = Math.round((Date.now() / 1000 - Number(sessions.find((s) => s.username === target).last_timestamp)) / 86400)
  log(`target: a chat idle for ${ageDays} days, ${tables.length} table(s) in ${shards.length} shard(s), ${shards.map((p) => Math.round(fs.statSync(p).size / 1048576) + ' MB').join(', ')}`)
  const before = new Map(); for (const p of shards) before.set(p, await fingerprint(p))
  const snap = await v2.createSnapshot({ rootDir: path.join(ROOT, '.cache', 'live-snapshots'), reason: 'live-anti-recall', databasePaths: shards })
  expect('snapshot of the chat shards', snap.ok)
  if (!snap.ok) throw new Error('snapshot failed: ' + snap.error)
  snapshots.push(snap.dir)
  const countBefore = (await oracle.call('getMessageCount', { sessionId: target })).count

  const ins = await call('installMessageAntiRevokeTriggers', { sessionIds: [target] })
  expect('v2 install on live', ins.success && ins.rows[0]?.success && ins.rows[0]?.alreadyInstalled === false)
  expect('legacy sees it installed', (await oracle.call('checkMessageAntiRevokeTriggers', { sessionIds: [target] })).rows[0]?.installed === true)
  expect('v2 sees it installed', (await call('checkMessageAntiRevokeTriggers', { sessionIds: [target] })).rows[0]?.installed === true)
  const again = await call('installMessageAntiRevokeTriggers', { sessionIds: [target] })
  expect('second install reports alreadyInstalled', again.rows[0]?.alreadyInstalled === true)
  const pageL = await oracle.call('getMessages', { sessionId: target, limit: 5, offset: 0 })
  expect('legacy still reads the chat', pageL.success && (await oracle.call('getMessageCount', { sessionId: target })).count === countBefore)
  const un = await call('uninstallMessageAntiRevokeTriggers', { sessionIds: [target] })
  expect('v2 uninstall on live', un.success)
  expect('legacy sees it removed', (await oracle.call('checkMessageAntiRevokeTriggers', { sessionIds: [target] })).rows[0]?.installed === false)
  for (const p of shards) {
    const d = diffSchema(before.get(p), await fingerprint(p))
    const residue = d.added.filter((k) => !/_weflow_anti_revoke_deleted_cache|weport_anti_recall_cache_age/.test(k))
    log(`schema after uninstall (${path.basename(p)}): +${d.added.length} -${d.removed.length} ~${d.changed.length}; added ${JSON.stringify(d.added)}`)
    expect(`schema restored apart from the kept cache table (${path.basename(p)})`, residue.length === 0 && d.removed.length === 0 && d.changed.length === 0)
  }

  // ---- Moments protection, only when the user has not installed it
  if (!snsV2.installed) {
    const snsDb = path.join(accountDir, 'db_storage', 'sns', 'sns.db')
    const snsSnap = await v2.createSnapshot({ rootDir: path.join(ROOT, '.cache', 'live-snapshots'), reason: 'live-sns', databasePaths: [snsDb] })
    expect('snapshot of sns.db', snsSnap.ok)
    if (!snsSnap.ok) throw new Error('sns snapshot failed')
    snapshots.push(snsSnap.dir)
    const snsBefore = await fingerprint(snsDb)
    const si = await call('installSnsBlockDeleteTrigger')
    expect('v2 moments install on live', si.success && si.alreadyInstalled === false)
    expect('legacy sees moments trigger', (await oracle.call('checkSnsBlockDeleteTrigger')).installed === true)
    const su = await call('uninstallSnsBlockDeleteTrigger')
    expect('v2 moments uninstall on live', su.success)
    expect('legacy sees moments trigger removed', (await oracle.call('checkSnsBlockDeleteTrigger')).installed === false)
    const d = diffSchema(snsBefore, await fingerprint(snsDb))
    expect('sns schema identical after uninstall', !d.added.length && !d.removed.length && !d.changed.length)
  } else {
    log('moments trigger already installed by the user: left unchanged')
  }
  const wx1 = weixin()
  expect(`WeChat still running (${wx0} -> ${wx1} processes)`, wx1 === wx0 && wx1 > 0)
} catch (error) {
  ok = false
  log('ERROR', error instanceof Error ? error.message.replace(/[0-9a-f]{32}/g, '<md5>') : String(error))
} finally {
  await call('close').catch(() => {})
  await oracle.stop().catch(() => {})
  if (ok) for (const dir of snapshots) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  else log(`snapshots kept for restore: ${snapshots.length}`)
  log(ok ? 'RESULT PASS' : 'RESULT FAIL')
}
