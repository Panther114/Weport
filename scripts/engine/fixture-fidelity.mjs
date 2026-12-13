// Fixture fidelity check: builds the default synthetic account and reads it
// through the legacy engine (the oracle). The fixture is realistic enough for
// differential testing only if the legacy engine sees exactly the invented
// sessions, messages, contacts and group members. Windows only.
//
// Run: node scripts/engine/fixture-fidelity.mjs [--keep]
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { LegacyOracle } from './legacy-oracle.mjs'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const out = path.join(ROOT, '.cache', 'fixture-build', 'fixture.cjs')
await build({
  stdin: {
    contents: `export * from './electron/engine/testing/fixture/builder'; export * from './electron/engine/testing/fixture/defaultAccount'`,
    resolveDir: ROOT, loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: out, logLevel: 'silent',
  external: ['better-sqlite3-multiple-ciphers'],
  define: { __dirname: JSON.stringify(path.join(ROOT, 'electron', 'engine', 'testing', 'fixture')) },
})
const fx = await import(pathToFileURL(out).href)
const spec = fx.defaultFixtureAccount()
const root = path.join(ROOT, '.cache', 'fixture-accounts', 'default')
const built = fx.buildFixtureAccount(root, spec)
const walFiles = fs.readdirSync(path.join(built.storageDir, 'message')).filter((f) => f.endsWith('-wal'))
console.log(`fixture built: ${built.accountDir.replace(ROOT, '.')} (WAL files: ${walFiles.join(', ') || 'none'})`)

let failures = 0
const check = (ok, label, detail = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`) }

const oracle = new LegacyOracle({ timeoutMs: 60_000 })
const record = {}
try {
  await oracle.start()
  const opened = await oracle.call('open', { accountDir: built.accountDir, hexKey: built.key })
  check(opened === true, 'legacy engine opens the fixture', opened === true ? '' : oracle.stderr.slice(-300))
  if (opened === true) {
    await oracle.call('setMyWxid', { wxid: spec.wxid }).catch(() => undefined)
    const sessions = await oracle.call('getSessions')
    record.sessions = sessions
    const names = (sessions.sessions || []).map((s) => s.username).sort()
    const expected = spec.chats.map((c) => c.username).sort()
    check(JSON.stringify(names) === JSON.stringify(expected), 'session list matches', JSON.stringify(names))
    record.messages = {}
    for (const chat of spec.chats) {
      const want = Object.values(chat.shards).flat().length
      const res = await oracle.call('getMessages', { sessionId: chat.username, limit: 50, offset: 0 })
      record.messages[chat.username] = res
      const got = res?.messages?.length ?? -1
      check(got === want, `messages of ${chat.username}`, `${got}/${want}`)
    }
    const members = await oracle.call('getGroupMembers', { chatroomId: spec.groups[0].username })
    record.groupMembers = members
    check((members?.members || []).length === spec.groups[0].members.length, 'group members', String((members?.members || []).length))
    const names2 = await oracle.call('getDisplayNames', { usernames: spec.contacts.map((c) => c.username) })
    record.displayNames = names2
    check(!!names2?.success, 'display names', JSON.stringify(names2?.map || names2).slice(0, 200))
  }
} catch (error) {
  failures++
  console.log(`FAIL  ${String(error?.message || error).slice(0, 300)}`)
} finally {
  await oracle.stop()
}
fs.writeFileSync(path.join(ROOT, '.cache', 'fixture-build', 'oracle-output.json'), JSON.stringify(record, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2))
if (!process.argv.includes('--keep')) fs.rmSync(root, { recursive: true, force: true })
console.log(`RESULT ${failures === 0 ? 'FAITHFUL' : 'NOT FAITHFUL'}`)
process.exit(failures === 0 ? 0 : 2)
