// Spike step 6: after SQLite3 Multiple Ciphers writes to a private copy
// (a table plus a trigger, then removal), the legacy WCDB engine must still
// open and read that copy exactly as before. Prints counts and PASS/FAIL only.
import Database from 'better-sqlite3-multiple-ciphers'
import path from 'node:path'
import { LegacyOracle } from './legacy-oracle.mjs'
import { copyAccount, findAccountDir, readBridgeInput, removePrivateCopy } from './real-profile.mjs'

const input = readBridgeInput()
const copy = copyAccount(findAccountDir(input.dbPath, input.wxid), 'spike-write')
let failures = 0
const report = (ok, label) => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`) }

async function legacySnapshot() {
  const oracle = new LegacyOracle()
  try {
    await oracle.start()
    const opened = await oracle.call('open', { accountDir: copy, hexKey: input.key })
    if (!opened) throw new Error(`legacy open failed: ${oracle.stderr.slice(-200)}`)
    const sessions = await oracle.call('getSessions')
    const list = sessions?.sessions || []
    const counts = await oracle.call('getMessageCount', { sessionId: list[0]?.username })
    return { sessions: list.length, firstCount: counts?.count ?? null }
  } finally {
    await oracle.stop()
  }
}

try {
  const before = await legacySnapshot()
  report(before.sessions > 0, `legacy engine reads the untouched copy (${before.sessions} sessions)`)

  const file = path.join(copy, 'db_storage', 'message', 'message_0.db')
  const db = new Database(file, { fileMustExist: true })
  db.pragma(`cipher='sqlcipher'`)
  db.pragma('legacy=4')
  db.pragma(`hexkey='${input.key}'`)
  db.exec(`create table _weport_spike(x integer);
    create trigger _weport_spike_t after insert on _weport_spike begin select 1; end;
    insert into _weport_spike values (1);`)
  db.close()

  const withTrigger = await legacySnapshot()
  report(JSON.stringify(withTrigger) === JSON.stringify(before), 'legacy engine reads the copy with a new table and trigger unchanged')

  const db2 = new Database(file, { fileMustExist: true })
  db2.pragma(`cipher='sqlcipher'`)
  db2.pragma('legacy=4')
  db2.pragma(`hexkey='${input.key}'`)
  db2.exec('drop trigger _weport_spike_t; drop table _weport_spike;')
  report(db2.pragma('integrity_check', { simple: true }) === 'ok', 'integrity_check after removal')
  db2.close()

  const after = await legacySnapshot()
  report(JSON.stringify(after) === JSON.stringify(before), 'legacy engine reads the copy after removal unchanged')
} catch (error) {
  failures++
  console.log(`FAIL  ${String(error?.message || error).slice(0, 300)}`)
} finally {
  removePrivateCopy(copy)
}
console.log(`RESULT ${failures === 0 ? 'GO' : 'NO-GO'}`)
process.exit(failures === 0 ? 0 : 2)
