// Reduces a raw host trace (ipc-record.mjs --trace) to the committed golden.
// Requests of read-only, stateless types are kept once per distinct payload;
// requests that change engine state (open/close, cursors, writes) are kept in
// full so the replay reproduces the same state sequence.
//
// Usage: node scripts/engine/host-trace-golden.mjs <raw-trace.json> [out.json]
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const [input, output = path.join(ROOT, 'electron', 'engine', 'testing', 'golden', 'host-trace.json')] = process.argv.slice(2)
const STATEFUL = new Set([
  'setPaths', 'setLogEnabled', 'setMonitor', 'testConnection', 'open', 'openScanned', 'close', 'shutdown',
  'openMessageCursor', 'fetchMessageBatch', 'closeMessageCursor',
  'installMessageAntiRevokeTriggers', 'uninstallMessageAntiRevokeTriggers', 'installSnsBlockDeleteTrigger',
  'uninstallSnsBlockDeleteTrigger', 'deleteSnsPost', 'updateMessage', 'deleteMessage', 'markAllSessionsRead',
  'importTableSnapshot', 'importTableSnapshotWithSchema', 'exportTableSnapshot',
])
const trace = JSON.parse(fs.readFileSync(input, 'utf8'))
const seen = new Set()
const reduced = []
for (const entry of trace) {
  if (!STATEFUL.has(entry.type)) {
    const key = `${entry.type}\u0000${JSON.stringify(entry.payload)}`
    if (seen.has(key)) continue
    seen.add(key)
  }
  reduced.push(entry)
}
fs.writeFileSync(output, JSON.stringify(reduced, null, 1) + '\n')
console.log(`${trace.length} requests -> ${reduced.length} -> ${path.relative(ROOT, output)}`)
