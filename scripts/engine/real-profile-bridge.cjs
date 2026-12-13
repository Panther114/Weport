// Electron entry that unlocks the user's stored Weport configuration for local
// verification scripts. It decrypts the saved account key with the real
// profile's safeStorage, then runs a plain Node script and passes
// { key, dbPath, wxid, imageXorKey, imageAesKey } on its stdin. Nothing secret
// is written to disk, logged or put in an environment variable.
//
// Usage: electron scripts/engine/real-profile-bridge.cjs <script.mjs> [args...]
// Only for local verification on the developer's own machine; never in CI.
const { app, safeStorage } = require('electron')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

app.setPath('userData', path.join(process.env.APPDATA || '', 'Weport'))
app.whenReady().then(() => {
  const [script, ...rest] = process.argv.slice(2).filter((arg) => !arg.startsWith('--inspect'))
  if (!script) {
    console.error('usage: electron real-profile-bridge.cjs <script.mjs> [args...]')
    app.exit(64)
    return
  }
  const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'Weport-config.json'), 'utf8'))
  const unwrap = (value) => (typeof value === 'string' && value.startsWith('safe:'))
    ? safeStorage.decryptString(Buffer.from(value.slice(5), 'base64'))
    : value
  const payload = JSON.stringify({
    key: unwrap(config.decryptKey),
    dbPath: config.dbPath,
    wxid: config.myWxid,
    imageXorKey: config.imageXorKey,
    imageAesKey: unwrap(config.imageAesKey),
  })
  // The child is this same Electron binary in Node mode, so native modules
  // rebuilt for Electron's ABI (better-sqlite3-multiple-ciphers) load in it.
  const child = spawn(process.execPath, [path.resolve(script), ...rest], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['pipe', 'inherit', 'inherit'],
  })
  child.stdin.end(payload)
  child.on('exit', (code) => app.exit(code ?? 1))
})
