// Replays a recorded legacy engine-host trace against the v2 engine.
//
// The trace (written by ipc-record.mjs --trace, then reduced by
// host-trace-golden.mjs) lists every request the services sent to the legacy
// host while the app ran the IPC matrix on the synthetic account, with the
// legacy response. This script rebuilds the same synthetic account, sends the
// same requests in the same order to electron/engine (in-process, plain Node)
// and compares each response after normalisation.
//
// Usage: node scripts/engine/host-replay.mjs [trace.json] [--type <name>] [--show <n>] [--allow docs/engine/differences.json]
// Exit code 0 only when every request matches or is listed in the allow file.
// The golden was recorded with TZ=Asia/Shanghai (ipc-record.mjs); date
// grouping must use the same zone. Set before any Date is created.
process.env.TZ = 'Asia/Shanghai'
import { build } from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { normalise } from './ipc-normalise.mjs'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')))
const traceFile = path.resolve(positional[0] || path.join(ROOT, 'electron', 'engine', 'testing', 'golden', 'host-trace.json'))
const onlyType = option('--type', '')
const show = Number(option('--show', '3'))
const allowFile = option('--allow', path.join(ROOT, 'docs', 'engine', 'differences.json'))
const allow = fs.existsSync(allowFile) ? (JSON.parse(fs.readFileSync(allowFile, 'utf8')).hostDifferences || []) : []

const buildDir = path.join(ROOT, '.cache', 'engine-build')
const external = ['better-sqlite3-multiple-ciphers', 'electron']
await build({
  stdin: {
    contents: `export * from './electron/engine/testing/fixture/builder'; export * from './electron/engine/testing/fixture/defaultAccount'`,
    resolveDir: ROOT, loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: path.join(buildDir, 'fixture.cjs'), logLevel: 'silent', external,
  define: { __dirname: JSON.stringify(path.join(ROOT, 'electron', 'engine', 'testing', 'fixture')) },
})
await build({
  stdin: {
    contents: `export { createEngine } from './electron/engine/core/createEngine'; export { dispatch } from './electron/engine/host/dispatch'`,
    resolveDir: ROOT, loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: path.join(buildDir, 'engine.cjs'), logLevel: 'silent', external,
})
const stamp = `?t=${Date.now()}`
const fx = await import(pathToFileURL(path.join(buildDir, 'fixture.cjs')).href + stamp)
const engine = await import(pathToFileURL(path.join(buildDir, 'engine.cjs')).href + stamp)

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'weport-host-replay-'))
const fixtureRoot = path.join(scratch, 'wechat')
const profile = path.join(scratch, 'profile')
fs.mkdirSync(profile, { recursive: true })
fx.buildFixtureAccount(fixtureRoot, fx.defaultFixtureAccount())

const placeholders = [['<FIXTURE>', fixtureRoot], ['<PROFILE>', profile], ['<SCRATCH>', scratch], ['<ROOT>', ROOT]]
function expand(value) {
  if (typeof value === 'string') {
    let out = value
    for (const [token, real] of placeholders) out = out.split(token).join(real)
    return out
  }
  if (Array.isArray(value)) return value.map(expand)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]))
  return value
}

const variants = (p) => [p, p.replace(/\\/g, '/'), p.replace(/\\/g, '\\\\')].flatMap((v) => [v, encodeURIComponent(v)])
const reverse = placeholders.flatMap(([token, real]) => variants(real).map((v) => [v, token])).sort((a, b) => b[0].length - a[0].length)
// Path separators differ between platforms; inside placeholder paths they are compared as '/'.
function unify(value) {
  if (typeof value === 'string') return /<(FIXTURE|PROFILE|SCRATCH|ROOT)>/.test(value) ? value.replace(/\\+/g, '/') : value
  if (Array.isArray(value)) return value.map(unify)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unify(v)]))
  return value
}
function canonical(value) {
  let text = JSON.stringify(value === undefined ? null : value, (k, v) => (typeof v === 'bigint' ? v.toString() : v))
  for (const [from, to] of reverse) text = text.split(JSON.stringify(from).slice(1, -1)).join(JSON.stringify(to).slice(1, -1))
  return unify(normalise(JSON.parse(text)))
}

const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8'))
const core = engine.createEngine()
const stats = new Map()
const failures = []
// Cursor ids are opaque handles. The recorded ids are mapped to the ids the
// engine under test returns, and compared as placeholders.
const cursorIds = new Map()
const CURSOR_TYPES = new Set(['fetchMessageBatch', 'closeMessageCursor'])
for (const [index, entry] of trace.entries()) {
  let payload = expand(entry.payload)
  if (CURSOR_TYPES.has(entry.type) && payload && cursorIds.has(payload.cursor)) payload = { ...payload, cursor: cursorIds.get(payload.cursor) }
  const response = await engine.dispatch(core, entry.type, payload)
  if (entry.type === 'openMessageCursor' && entry.result?.cursor !== undefined && response.result?.cursor !== undefined) {
    cursorIds.set(entry.result.cursor, response.result.cursor)
  }
  if (onlyType && entry.type !== onlyType) continue
  const masked = (value) => (entry.type === 'openMessageCursor' && value && typeof value === 'object' && 'cursor' in value ? { ...value, cursor: '<CURSOR>' } : value)
  const expected = canonical(masked('error' in entry ? { __error: entry.error } : entry.result))
  const actual = canonical(masked('error' in response ? { __error: response.error } : response.result))
  const same = JSON.stringify(expected) === JSON.stringify(actual)
  const stat = stats.get(entry.type) || { pass: 0, fail: 0, missing: 0 }
  const missing = typeof response.error === 'string' && response.error.startsWith('engine method not implemented')
  // A rule names the request type ('*' for any) and optionally regular
  // expressions over the payload, the expected and the actual response.
  const allowed = !same && allow.find((rule) => (rule.type === '*' || rule.type === entry.type)
    && (!rule.payload || new RegExp(rule.payload).test(JSON.stringify(entry.payload)))
    && (!rule.expected || new RegExp(rule.expected).test(JSON.stringify(expected)))
    && (!rule.actual || new RegExp(rule.actual).test(JSON.stringify(actual))))
  if (same || allowed) stat.pass += 1
  else if (missing) stat.missing += 1
  else {
    stat.fail += 1
    failures.push({ index, type: entry.type, payload: entry.payload, expected, actual })
  }
  stats.set(entry.type, stat)
}
await core.close()
fs.rmSync(scratch, { recursive: true, force: true })

const clip = (value, n = 600) => { const t = JSON.stringify(value); return t.length > n ? `${t.slice(0, n)}…` : t }
const shownPerType = new Map()
for (const failure of failures) {
  const count = shownPerType.get(failure.type) || 0
  if (count >= show) continue
  shownPerType.set(failure.type, count + 1)
  console.log(`\nFAIL #${failure.index} ${failure.type} ${clip(failure.payload, 200)}`)
  console.log(`  expected: ${clip(failure.expected)}`)
  console.log(`  actual:   ${clip(failure.actual)}`)
}
let pass = 0; let fail = 0; let missing = 0
console.log('\ntype'.padEnd(36) + 'pass  fail  missing')
for (const [type, stat] of [...stats.entries()].sort()) {
  pass += stat.pass; fail += stat.fail; missing += stat.missing
  console.log(type.padEnd(35) + String(stat.pass).padStart(4) + String(stat.fail).padStart(6) + String(stat.missing).padStart(9))
}
console.log(`\nTOTAL pass ${pass}, fail ${fail}, not implemented ${missing}`)
process.exit(fail === 0 && missing === 0 ? 0 : 1)
