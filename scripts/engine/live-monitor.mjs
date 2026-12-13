// Runs the legacy monitor and the v2 monitor side by side on the live account
// (read-only) and compares which database files each reports, how many v2
// message-shard events named advanced tables, and the delay of v2 relative to
// legacy. Output is counts and masked file names only.
//
// Usage: npm run engine:live-monitor -- [minutes, default 20]
import { build } from 'esbuild'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { LegacyOracle } from './legacy-oracle.mjs'
import { findAccountDir, readBridgeInput } from './real-profile.mjs'
const ROOT = path.resolve(import.meta.dirname, '..', '..')
const minutes = Number(process.argv[2] || 20)
const buildDir = path.join(ROOT, '.cache', 'engine-build')
await build({ stdin: { contents: `export { createEngine } from './electron/engine/core/createEngine'; export { dispatch } from './electron/engine/host/dispatch'`, resolveDir: ROOT, loader: 'ts' },
  bundle: true, platform: 'node', format: 'cjs', outfile: path.join(buildDir, 'monitor-compare.cjs'), logLevel: 'silent', external: ['better-sqlite3-multiple-ciphers', 'electron'] })
const v2 = await import(pathToFileURL(path.join(buildDir, 'monitor-compare.cjs')).href + `?t=${Date.now()}`)
const input = readBridgeInput()
const accountDir = findAccountDir(input.dbPath, input.wxid)
const legacy = [], fresh = []
const oracle = new LegacyOracle({ timeoutMs: 300000 })
oracle.onEvent = (msg) => { try { const j = JSON.parse(msg.payload.json); legacy.push({ at: Date.now(), db: path.basename(String(j.db || '')) || String(j.db), table: j.table }) } catch { legacy.push({ at: Date.now(), db: '?' }) } }
await oracle.start()
await oracle.call('open', { accountDir, hexKey: input.key })
await oracle.call('setMonitor')
const engine = v2.createEngine()
engine.setEventSink((type, payload) => { if (type === 'monitor') { const j = JSON.parse(payload.json); fresh.push({ at: Date.now(), db: j.db, table: j.table, tables: j.tables?.length ?? null }) } })
await v2.dispatch(engine, 'open', { accountDir, hexKey: input.key })
console.log('[mon] v2 setMonitor', JSON.stringify((await v2.dispatch(engine, 'setMonitor', {})).result), `for ${minutes} min`)
await new Promise((r) => setTimeout(r, minutes * 60000))
const byDb = (list) => list.reduce((m, e) => m.set(e.db, (m.get(e.db) || 0) + 1), new Map())
const mask = (s) => String(s).replace(/[0-9a-f]{32}/g, '<md5>')
console.log('[mon] legacy events', legacy.length, JSON.stringify([...byDb(legacy)].map(([k, v]) => [mask(k), v])))
console.log('[mon] legacy table values', JSON.stringify([...new Set(legacy.map((e) => mask(e.table)))]))
console.log('[mon] v2 events', fresh.length, JSON.stringify([...byDb(fresh)].map(([k, v]) => [mask(k), v])))
const shardEvents = fresh.filter((e) => e.tables !== null)
console.log('[mon] v2 message-shard events', shardEvents.length, 'with advanced tables', shardEvents.filter((e) => e.tables > 0).length)
// Coverage: every legacy event should have a v2 event on the same file within 3 s, and vice versa.
const covered = (a, b) => a.filter((e) => b.some((f) => f.db === e.db && Math.abs(f.at - e.at) <= 3000)).length
console.log('[mon] legacy events matched by v2 within 3 s', covered(legacy, fresh), '/', legacy.length)
console.log('[mon] v2 events matched by legacy within 3 s', covered(fresh, legacy), '/', fresh.length)
const lags = legacy.map((e) => { const f = fresh.filter((x) => x.db === e.db && x.at >= e.at - 3000).sort((a, b) => a.at - b.at)[0]; return f ? f.at - e.at : null }).filter((x) => x !== null).sort((a, b) => a - b)
if (lags.length) console.log('[mon] v2 minus legacy delay ms: median', lags[Math.floor(lags.length / 2)], 'max', lags[lags.length - 1])
await v2.dispatch(engine, 'close', {})
await oracle.stop()
console.log('[mon] done')
