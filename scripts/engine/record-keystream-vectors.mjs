// Records ISAAC64 keystream vectors from the legacy WASM decoder
// (electron/assets/wasm) so that the v2 implementation, written from the
// public ISAAC64 description, can be proven byte-identical without the WASM.
//
// Output: electron/engine/testing/golden/isaac64-vectors.json
// Each vector: key (decimal string as stored in Moments XML), size, the
// first 64 bytes of the raw keystream in hex, and the SHA-256 of the raw
// keystream. `getKeystream` (the value the decrypt path uses) is the raw
// keystream reversed; it is recorded as well.
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const outfile = path.join(ROOT, '.cache', 'keystream-build', 'wasm.cjs')
await build({
  entryPoints: [path.join(ROOT, 'electron', 'services', 'wasmService.ts')],
  bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent',
  // Plain Node has no Electron `app`; the service only reads `app.isPackaged`.
  plugins: [{ name: 'electron-stub', setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports = { app: { isPackaged: false } }', loader: 'js' }))
  } }],
  // wasmService resolves `${__dirname}/../electron/assets/wasm` in development.
  define: { __dirname: JSON.stringify(path.join(ROOT, 'dist-electron')) },
})
const { WasmService } = await import(pathToFileURL(outfile).href)
const service = WasmService.getInstance()

const KEYS = ['0', '1', '42', '123456789', '2147483648', '4294967296', '9007199254740993', '12345678901234567890', '18446744073709551615']
const SIZES = [8, 64, 1024, 131072]
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const vectors = []
for (const key of KEYS) {
  for (const size of SIZES) {
    const raw = await service.getRawKeystream(key, size)
    const stream = await service.getKeystream(key, size)
    vectors.push({ key, size, rawHead: raw.subarray(0, 64).toString('hex'), rawSha256: sha(raw), keystreamSha256: sha(stream) })
  }
}
// Unaligned request: getKeystream rounds up to a multiple of 8 before reversing.
for (const size of [1, 7, 13, 100003]) {
  const stream = await service.getKeystream('987654321', size)
  vectors.push({ key: '987654321', size, keystreamOnly: true, keystreamHead: stream.subarray(0, 64).toString('hex'), keystreamSha256: sha(stream) })
}
const target = path.join(ROOT, 'electron', 'engine', 'testing', 'golden', 'isaac64-vectors.json')
fs.writeFileSync(target, JSON.stringify({ source: 'electron/assets/wasm/wasm_video_decode.wasm (pre-mit-baseline)', vectors }, null, 1) + '\n')
console.log(`${vectors.length} vectors -> ${path.relative(ROOT, target)}`)
