// Compares two IPC records written by ipc-record.mjs.
//
// Usage: node scripts/engine/ipc-diff.mjs <expected.json> <actual.json> [--allow docs/engine/differences.json]
//
// Both records are normalised by ipc-normalise.mjs when recorded; the
// normalisation is re-applied here so older raw records still compare.
// Every remaining difference fails the run unless an entry in the allow file
// names its path with a reason. Intentional behaviour changes of the v2
// engine are recorded there.
import fs from 'node:fs'
import { canonicaliseExports, normalise } from './ipc-normalise.mjs'

const [expectedFile, actualFile] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const allowIndex = process.argv.indexOf('--allow')
const allowFile = allowIndex >= 0 ? process.argv[allowIndex + 1] : null
const allow = allowFile && fs.existsSync(allowFile) ? JSON.parse(fs.readFileSync(allowFile, 'utf8')).differences || [] : []

const differences = []
function compare(a, b, path) {
  if (JSON.stringify(a) === JSON.stringify(b)) return
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    for (const key of keys) compare(a[key], b[key], Array.isArray(a) ? `${path}[${key}]` : `${path}.${key}`)
    return
  }
  differences.push({ path, expected: a, actual: b })
}

const expected = normalise(canonicaliseExports(JSON.parse(fs.readFileSync(expectedFile, 'utf8'))))
const actual = normalise(canonicaliseExports(JSON.parse(fs.readFileSync(actualFile, 'utf8'))))
compare(expected.channels, actual.channels, 'channels')
compare(expected.calls, actual.calls, 'calls')
compare(expected.exports, actual.exports, 'exports')

const allowed = []
const failing = []
for (const diff of differences) {
  const rule = allow.find((entry) => new RegExp(entry.path).test(diff.path))
  if (rule) allowed.push({ ...diff, reason: rule.reason })
  else failing.push(diff)
}
const show = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text === undefined ? 'undefined' : text.length > 160 ? `${text.slice(0, 160)}…` : text
}
for (const diff of failing.slice(0, Number(process.env.DIFF_LIMIT || 40))) {
  console.log(`DIFF ${diff.path}\n  expected: ${show(diff.expected)}\n  actual:   ${show(diff.actual)}`)
}
const orphaned = actual.channels?.preloadWithoutHandler ?? []
if (orphaned.length) {
  console.log(`CHANNEL PARITY: ${orphaned.length} preload channel(s) have no main-process handler: ${orphaned.join(', ')}`)
  failing.push({ path: 'channels.preloadWithoutHandler', expected: [], actual: orphaned })
}
console.log(`${failing.length} unexplained differences, ${allowed.length} allowed`)
process.exit(failing.length === 0 ? 0 : 1)
