// Normalisation shared by ipc-record.mjs (applied once, at recording time,
// relative to the recording clock) and ipc-diff.mjs (idempotent re-application).
//
// - Timestamps within RECENT_MS of the recording time come from "generated at"
//   fields, not from the account, and are replaced by placeholders.
// - Export task identifiers and timing fields are replaced.
// - Arrays whose order the API does not define (UNORDERED) are sorted.
// - Ledger lines and manifest units are written in completion order by
//   concurrent export workers and are sorted; their integrity hashes are
//   derived from bodies (compared directly) and are dropped.

const RECENT_MS = 3 * 24 * 3600 * 1000
let now = Date.now()
export function setClock(ms) { now = ms }
const UNORDERED = [/\.successSessionIds$/, /\.failedSessionIds$/]

function isRecentLocal(y, mo, d, h, mi, se) {
  const t = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se)).getTime()
  return Math.abs(t - now) < RECENT_MS
}

export function normaliseString(value) {
  return value
    .replace(/export-\d{13}-\d+/g, 'export-<ID>')
    .replace(/(20\d\d)(\\?-)(\d\d)\2(\d\d)[ T](\d\d):(\d\d):(\d\d)(?![.\dZ])/g, (m, y, sep, mo, d, h, mi, se) => (isRecentLocal(y, mo, d, h, mi, se) ? '<NOW-LOCAL>' : m))
    .replace(/\b20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z\b/g, (m) => (Math.abs(Date.parse(m) - now) < RECENT_MS ? '<NOW-ISO>' : m))
    .replace(/\b(1[7-9]\d{11})\b/g, (m) => (Math.abs(Number(m) - now) < RECENT_MS ? '<NOW-MS>' : m))
    .replace(/\b(1[7-9]\d{8})\b/g, (m) => (Math.abs(Number(m) * 1000 - now) < RECENT_MS ? '<NOW-S>' : m))
    .replace(/export-[0-9a-f-]{8,}/g, 'export-<ID>')
}

const TIMING_KEY = /(elapsed|duration|took)_?(ms|seconds)?$/i

export function normalise(value, path = '') {
  if (TIMING_KEY.test(path.split('.').pop() || '') && typeof value === 'number') return '<TIMING>'
  if (typeof value === 'string') return normaliseString(value)
  if (typeof value === 'number') {
    if (value > 1.7e12 && Math.abs(value - now) < RECENT_MS) return '<NOW-MS>'
    if (value > 1.7e9 && value < 2e9 && Math.abs(value * 1000 - now) < RECENT_MS) return '<NOW-S>'
    return value
  }
  if (Array.isArray(value)) {
    const items = value.map((item, i) => normalise(item, `${path}[${i}]`))
    if (UNORDERED.some((re) => re.test(path))) items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    return items
  }
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = normalise(value[key], path ? `${path}.${key}` : key)
    return out
  }
  return value
}

// Export sessions run concurrently, so ledger lines and manifest units are
// written in completion order; their order carries no meaning.
// Integrity hashes and byte counts in ledgers and manifests are derived from
// artifact bodies that embed the export time, or from source-file mtimes of
// the freshly built fixture. The bodies are compared
// directly after normalisation, so the derived values are dropped here.
const DERIVED_KEY = /^(sha256|bytes|size|hash|contentHash|artifactHash|sourceFingerprint)$/i
function dropDerived(value) {
  if (Array.isArray(value)) return value.map(dropDerived)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !DERIVED_KEY.test(key)).map(([key, v]) => [key, dropDerived(v)]))
  }
  return value
}

export function canonicaliseExports(record) {
  for (const format of Object.values(record.exports || {})) {
    for (const [name, content] of Object.entries(format.files || {})) {
      if (typeof content !== 'string') continue
      if (name.endsWith('.jsonl')) {
        format.files[name] = content.split('\n').filter(Boolean)
          .map((line) => JSON.stringify(normalise(dropDerived(JSON.parse(line)))))
          .map((line) => line.replace(/"artifact":"([a-z-]+)#[0-9a-f]+#/g, '"artifact":"$1#<HASH>#'))
          .sort()
      } else if (name.endsWith('export-manifest.json')) {
        const manifest = dropDerived(JSON.parse(content))
        if (Array.isArray(manifest.units)) manifest.units.sort((a, b) => JSON.stringify(normalise(a)).localeCompare(JSON.stringify(normalise(b))))
        format.files[name] = manifest
      }
    }
  }
  return record
}

