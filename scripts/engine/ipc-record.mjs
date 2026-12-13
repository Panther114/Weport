// IPC-level recorder for differential testing.
//
// Launches a Weport build (the legacy oracle build or the current tree) against
// a freshly generated synthetic account, calls a fixed matrix of engine-facing
// window.electronAPI methods from the hidden renderer, exports every format,
// normalises run-specific values and writes one JSON record. Two records (old
// vs new) are compared by scripts/engine/ipc-diff.mjs.
//
// Usage: node scripts/engine/ipc-record.mjs --app <appDir> --out <record.json>
//        node scripts/engine/ipc-record.mjs --exe <packaged executable> --out <record.json>
//   <appDir> is a directory whose package.json "main" points at a built
//   dist-electron/main.js, for example .cache/oracle-src or the repository root.
//   --exe launches a packaged build instead (release/win-unpacked/Weport.exe),
//   which also covers app.asar packaging and unpacked native modules.
import { _electron } from 'playwright-core'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import ExcelJS from 'exceljs'
import { CALL_MATRIX, EXPORT_FORMATS } from './ipc-matrix.mjs'
import { canonicaliseExports, normalise } from './ipc-normalise.mjs'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : fallback }
const packagedExe = arg('--exe', '') ? path.resolve(arg('--exe', '')) : ''
const appDir = path.resolve(arg('--app', ROOT))
const outFile = path.resolve(arg('--out', path.join(ROOT, '.cache', 'ipc-records', 'record.json')))
const only = arg('--only', '')
const traceFile = arg('--trace', '')

// 1. Synthetic account.
const bundle = path.join(ROOT, '.cache', 'fixture-build', 'fixture.cjs')
await build({
  stdin: { contents: `export * from './electron/engine/testing/fixture/builder'; export * from './electron/engine/testing/fixture/defaultAccount'`, resolveDir: ROOT, loader: 'ts' },
  bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent', external: ['better-sqlite3-multiple-ciphers'],
  define: { __dirname: JSON.stringify(path.join(ROOT, 'electron', 'engine', 'testing', 'fixture')) },
})
const fx = await import(pathToFileURL(bundle).href + `?t=${Date.now()}`)
// A fixed location keeps absolute paths (including URL-encoded message keys)
// identical between the two builds being compared.
const scratch = path.join(os.tmpdir(), 'weport-ipc-record')
fs.rmSync(scratch, { recursive: true, force: true })
fs.mkdirSync(scratch, { recursive: true })
const fixtureRoot = path.join(scratch, 'wechat')
const profile = path.join(scratch, 'profile')
const exportRoot = path.join(scratch, 'exports')
fs.mkdirSync(profile, { recursive: true })
fs.mkdirSync(exportRoot, { recursive: true })
const spec = fx.defaultFixtureAccount()
const built = fx.buildFixtureAccount(fixtureRoot, spec)

fs.writeFileSync(path.join(profile, 'Weport-config.json'), JSON.stringify({
  dbPath: fixtureRoot, myWxid: spec.wxid, decryptKey: built.key,
  wxidConfigs: { [spec.wxid]: { decryptKey: built.key, updatedAt: 1 } },
  messagePushEnabled: false, mcpEnabled: false, httpApiEnabled: false, launchAtStartup: false,
  cachePath: path.join(scratch, 'cache'),
}))

// 2. Launch hidden.
// A fixed time zone keeps date strings in goldens independent of the machine.
const env = { ...process.env, WEPORT_PROBE_OFFSCREEN: '1', TZ: 'UTC' } // see host-direct-record.mjs: the only zone the legacy DLL and Node read alike
for (const name of Object.keys(env)) if (name === 'ELECTRON_RUN_AS_NODE' || name === 'WEPORT_UI_DEMO' || name === 'VITE_DEV_SERVER_URL' || name.startsWith('WEPORT_SCREENSHOT_')) delete env[name]
const electronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
const app = packagedExe
  ? await _electron.launch({ executablePath: packagedExe, args: ['--background', `--user-data-dir=${profile}`], env, cwd: path.dirname(packagedExe), timeout: 180000 })
  : await _electron.launch({ executablePath: electronExe, args: [appDir, '--background', `--user-data-dir=${profile}`], env, cwd: appDir, timeout: 180000 })
const record = { app: packagedExe ? path.basename(packagedExe) : path.relative(ROOT, appDir) || '.', calls: {}, exports: {} }
// Engine host lines (spawn route, shadow comparisons) from the main process;
// they carry request types, counts and timings only.
for (const stream of [app.process().stdout, app.process().stderr]) {
  stream?.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) if (/\[engine-(host|shadow)\]/.test(line)) console.log(line.trim())
  })
}
try {
  const deadline = Date.now() + 90000
  while (Date.now() < deadline && !(await app.evaluate(({ app }) => app.isReady() && app.listenerCount('activate') > 0))) await new Promise((r) => setTimeout(r, 50))
  if (traceFile) {
    // Capture every request to the engine host and its response. The host is a
    // child process spoken to over the Node IPC channel, so patching
    // ChildProcess.send/emit in the main process sees the whole protocol.
    const installed = await app.evaluate(() => {
      const cp = process.mainModule?.require?.('child_process')
      if (!cp) return false
      const trace = (globalThis.__hostTrace = [])
      const pending = new Map()
      // Node assigns `send` per instance when it sets up the IPC channel, so
      // each spawned child is instrumented individually.
      const instrument = (child) => {
        if (!child || typeof child.send !== 'function') return child
        const send = child.send.bind(child)
        child.send = (message, ...rest) => {
          if (message && typeof message === 'object' && 'id' in message && 'type' in message) {
            const entry = { type: message.type, payload: message.payload }
            pending.set(message.id, entry)
            trace.push(entry)
          }
          return send(message, ...rest)
        }
        child.on('message', (message) => {
          if (!message || typeof message !== 'object' || !('id' in message)) return
          const entry = pending.get(message.id)
          if (!entry) return
          pending.delete(message.id)
          if ('error' in message) entry.error = message.error
          else entry.result = message.result
        })
        return child
      }
      for (const name of ['spawn', 'fork']) {
        const original = cp[name]
        cp[name] = function (...args) { return instrument(original.apply(this, args)) }
      }
      return true
    })
    if (!installed) throw new Error('host trace: child_process is not reachable from the main process')
  }
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    const hide = BrowserWindow.prototype.hide
    BrowserWindow.prototype.show = function () { hide.call(this) }
    BrowserWindow.prototype.showInactive = function () { hide.call(this) }
    BrowserWindow.prototype.maximize = function () { hide.call(this) }
    BrowserWindow.prototype.focus = function () {}
    electronApp.emit('activate')
  })
  const page = await app.firstWindow()
  await page.locator('.rail-item').first().waitFor({ timeout: 180000 })
  const connected = await page.evaluate(() => window.electronAPI.chat.connect())
  record.calls['chat.connect'] = connected

  // Channel parity: every channel the preload invokes must have a handler in
  // the main process once start-up has finished. The registered set is part of
  // the record, so a removed or renamed channel shows up as a difference.
  const preloadSource = fs.readFileSync(path.join(appDir, 'electron', 'preload.ts'), 'utf8')
  const preloadChannels = [...new Set([...preloadSource.matchAll(/ipcRenderer\.invoke\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]))].sort()
  const registered = (await app.evaluate(({ ipcMain }) => [...(ipcMain._invokeHandlers?.keys?.() ?? [])])).sort()
  record.channels = {
    registered,
    preloadWithoutHandler: preloadChannels.filter((c) => !registered.includes(c)),
    handlerWithoutPreload: registered.filter((c) => !preloadChannels.includes(c)),
  }

  // 3. Call matrix.
  const context = { owner: spec.wxid, chats: spec.chats.map((c) => c.username), group: spec.groups[0].username, contacts: spec.contacts.map((c) => c.username) }
  for (const entry of CALL_MATRIX(context)) {
    if (only && !entry.id.startsWith(only)) continue
    record.calls[entry.id] = await page.evaluate(async ({ method, args }) => {
      const fn = method.split('.').reduce((obj, key) => obj?.[key], window.electronAPI)
      if (typeof fn !== 'function') return { __missing: method }
      try {
        return await fn(...args)
      } catch (error) {
        return { __threw: String(error?.message || error) }
      }
    }, { method: entry.method, args: entry.args })
  }

  // 4. Exports.
  for (const format of only && only !== 'export' ? [] : EXPORT_FORMATS) {
    const out = path.join(exportRoot, format)
    fs.mkdirSync(out, { recursive: true })
    const options = { format, sessionIds: context.chats, exportMedia: false, exportAvatars: false, sessionLayout: 'per-session', exportConflictStrategy: 'overwrite' }
    const result = await page.evaluate(({ out, options }) => window.electronAPI.export.exportSessions(out, options), { out, options })
    const files = {}
    const readWorkbook = async (file) => {
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.readFile(file)
      return workbook.worksheets.map((sheet) => ({
        name: sheet.name,
        rows: sheet.getSheetValues().filter(Boolean).map((row) => (Array.isArray(row) ? row.slice(1) : row)),
      }))
    }
    const pendingWorkbooks = []
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) { walk(full); continue }
        const rel = path.relative(out, full).replace(/\\/g, '/')
        const buf = fs.readFileSync(full)
        const isText = /\.(txt|json|jsonl|md|html|sql|csv|log)$/i.test(entry.name)
        if (/\.xlsx$/i.test(entry.name)) pendingWorkbooks.push(readWorkbook(full).then((sheets) => { files[rel] = { sheets } }))
        else files[rel] = isText ? buf.toString('utf8') : { sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length }
      }
    }
    walk(out)
    await Promise.all(pendingWorkbooks)
    record.exports[format] = { result, files }
  }
  if (traceFile) record.hostTrace = await app.evaluate(() => globalThis.__hostTrace || [])
} finally {
  await app.close().catch(() => undefined)
}

// 5. Normalise run-specific values.
const variants = (p) => [p, p.replace(/\\/g, '/'), p.replace(/\\/g, '\\\\'), p.replace(/\\/g, '\\\\\\\\')]
  .flatMap((v) => [v, encodeURIComponent(v)])
const replacements = [
  ...variants(fixtureRoot).map((v) => [v, '<FIXTURE>']),
  ...variants(exportRoot).map((v) => [v, '<EXPORT>']),
  ...variants(profile).map((v) => [v, '<PROFILE>']),
  ...variants(scratch).map((v) => [v, '<SCRATCH>']),
  ...variants(ROOT).map((v) => [v, '<ROOT>']),
]
let text = JSON.stringify(record, (key, value) => (typeof value === 'bigint' ? value.toString() : value))
for (const [from, to] of replacements.sort((a, b) => b[0].length - a[0].length)) text = text.split(from).join(to)
text = JSON.stringify(normalise(canonicaliseExports(JSON.parse(text))), null, 1)
// Goldens are committed: refuse to write anything that still names this machine.
const leaks = [os.homedir(), os.userInfo().username].flatMap((v) => [v, encodeURIComponent(v)]).filter((v) => v.length >= 3 && text.includes(v))
if (leaks.length) {
  fs.rmSync(scratch, { recursive: true, force: true })
  throw new Error(`record still contains ${leaks.length} machine-specific value(s); extend the normalisation`)
}
fs.mkdirSync(path.dirname(outFile), { recursive: true })
if (traceFile) {
  const parsed = JSON.parse(text)
  fs.mkdirSync(path.dirname(path.resolve(traceFile)), { recursive: true })
  fs.writeFileSync(path.resolve(traceFile), JSON.stringify(parsed.hostTrace, null, 1))
  delete parsed.hostTrace
  text = JSON.stringify(parsed, null, 1)
}
fs.writeFileSync(outFile, text)
fs.rmSync(scratch, { recursive: true, force: true })
console.log(`recorded ${Object.keys(record.calls).length} calls and ${Object.keys(record.exports).length} export formats -> ${path.relative(ROOT, outFile)}`)
