// Records legacy engine-host responses for an explicit request matrix on the
// synthetic account: the methods the services do not reach during the IPC
// recording (type and date statistics, reports, media, voice, hardlinks,
// emoticons, Moments) and the write operations, each followed by reads that
// show their effect. Output has the same shape as the reduced host trace and
// is replayed by host-replay.mjs.
//
// Usage: node scripts/engine/host-direct-record.mjs [out.json]
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { LegacyOracle } from './legacy-oracle.mjs'
import { normalise } from './ipc-normalise.mjs'

// UTC: the legacy DLL's C runtime cannot parse IANA names such as
// Asia/Shanghai and silently uses UTC, while Node honours them; UTC is the one
// zone both engines read the same way.
process.env.TZ = 'UTC'
const ROOT = path.resolve(import.meta.dirname, '..', '..')
const out = path.resolve(process.argv[2] || path.join(ROOT, 'electron', 'engine', 'testing', 'golden', 'host-direct.json'))

const bundle = path.join(ROOT, '.cache', 'engine-build', 'fixture-direct.cjs')
await build({
  stdin: { contents: `export * from './electron/engine/testing/fixture/builder'; export * from './electron/engine/testing/fixture/defaultAccount'`, resolveDir: ROOT, loader: 'ts' },
  bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent', external: ['better-sqlite3-multiple-ciphers'],
  define: { __dirname: JSON.stringify(path.join(ROOT, 'electron', 'engine', 'testing', 'fixture')) },
})
const fx = await import(pathToFileURL(bundle).href + `?t=${Date.now()}`)
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'weport-host-direct-'))
const fixtureRoot = path.join(scratch, 'wechat')
const spec = fx.defaultFixtureAccount()
const built = fx.buildFixtureAccount(fixtureRoot, spec)
const accountDir = built.accountDir
const db = (...parts) => path.join(accountDir, 'db_storage', ...parts)
const md5 = (value) => createHash('md5').update(value).digest('hex')
const table = (username) => `Msg_${md5(username)}`

const OWNER = spec.wxid
const [ALICE, BOB] = spec.chats.map((chat) => chat.username)
const GROUP = spec.groups[0].username
const NEWS = spec.chats.find((chat) => chat.username.startsWith('gh_')).username
const ALL = spec.chats.map((chat) => chat.username)
const messagesOf = (username) => Object.values(spec.chats.find((chat) => chat.username === username).shards).flat()
const aliceMessage = (localId) => messagesOf(ALICE).find((m) => m.localId === localId)
const voice = spec.voices[0]
const image = spec.hardlinks.find((link) => link.kind === 'image')
const video = spec.hardlinks.find((link) => link.kind === 'video')
const sticker = /md5="([0-9a-f]{32})"/.exec(messagesOf(ALICE).find((m) => m.type === 47).content)[1]
const Y2025 = [1735660800, 1767196799]
const Y2023 = [1672502400, 1704038399]

const requests = [
  ['open', { accountDir, hexKey: built.key }],
  ['getContactTypeCounts', {}],
  ['getGroupMemberCount', { chatroomId: GROUP }],
  ['getMessageTables', { sessionId: ALICE }],
  ['getMessageTables', { sessionId: 'wxid_unknown' }],
  ['getMessageCount', { sessionId: ALICE }],
  ['getMessageCounts', { sessionIds: ALL }],
  ['getMessages', { sessionId: ALICE, limit: 5, offset: 0 }],
  ['getMessages', { sessionId: ALICE, limit: 5, offset: 5 }],
  ['getMessages', { sessionId: BOB, limit: 50, offset: 0 }],
  ['getMessageById', { sessionId: ALICE, localId: 5 }],
  ['getMessageById', { sessionId: ALICE, localId: 9 }],
  ['getMessageById', { sessionId: BOB, localId: 999 }],
  ['getMessageByServerId', { sessionId: ALICE, svrid: String(aliceMessage(5).serverId) }],
  ['getMessageByServerId', { sessionId: ALICE, svrid: '1' }],
  ['getMessagesByType', { sessionId: ALICE, localType: 1, ascending: false, limit: 10, offset: 0 }],
  ['getMessagesByType', { sessionId: ALICE, localType: 3, ascending: true, limit: 10, offset: 0 }],
  ['getMessagesByType', { sessionId: BOB, localType: 49, ascending: true, limit: 3, offset: 2 }],
  ['getMessagesByType', { sessionId: BOB, localType: 34, ascending: false, limit: 10, offset: 0 }],
  ['getSessionMessageTypeStats', { sessionId: ALICE, beginTimestamp: 0, endTimestamp: 0 }],
  ['getSessionMessageTypeStats', { sessionId: BOB, beginTimestamp: 1765004000, endTimestamp: 1765004500 }],
  ['getSessionMessageTypeStatsBatch', { sessionIds: ALL, options: {} }],
  ['getSessionMessageTypeStatsBatch', { sessionIds: [ALICE, GROUP], options: { beginTimestamp: Y2025[0], endTimestamp: Y2025[1] } }],
  ['getSessionMessageDateCounts', { sessionId: ALICE }],
  ['getSessionMessageDateCountsBatch', { sessionIds: ALL }],
  ['getMessageMeta', { dbPath: db('message', 'message_2.db'), tableName: table(ALICE), limit: 4, offset: 0 }],
  ['getMessageMeta', { dbPath: db('message', 'message_2.db'), tableName: table(ALICE), limit: 4, offset: 4 }],
  ['getMessageTableTimeRange', { dbPath: db('message', 'message_2.db'), tableName: table(ALICE) }],
  ['getTableSchema', { kind: 'message', dbPath: db('message', 'message_2.db'), tableName: table(ALICE) }],
  ['getMediaStream', { options: { sessionId: ALICE, mediaType: 'all', limit: 50, offset: 0 } }],
  ['getMediaStream', { options: { sessionId: ALICE, mediaType: 'image', limit: 50, offset: 0 } }],
  ['getMediaStream', { options: { mediaType: 'video', limit: 50, offset: 0 } }],
  ['getAvailableYears', { sessionIds: ALL }],
  ['getAggregateStats', { sessionIds: ALL, beginTimestamp: Y2025[0], endTimestamp: Y2025[1] }],
  ['getAnnualReportStats', { sessionIds: ALL, beginTimestamp: Y2025[0], endTimestamp: Y2025[1] }],
  ['getAnnualReportStats', { sessionIds: ALL, beginTimestamp: Y2023[0], endTimestamp: Y2023[1] }],
  ['getAnnualReportExtras', { sessionIds: ALL, beginTimestamp: Y2025[0], endTimestamp: Y2025[1], peakDayBegin: 1765036800, peakDayEnd: 1765123199 }],
  ['getDualReportStats', { sessionId: ALICE, beginTimestamp: Y2025[0], endTimestamp: Y2025[1] }],
  ['getDualReportStats', { sessionId: BOB, beginTimestamp: 0, endTimestamp: 0 }],
  ['getGroupStats', { chatroomId: GROUP, beginTimestamp: Y2025[0], endTimestamp: Y2025[1] }],
  ['getMyFootprintStats', { options: { beginTimestamp: Y2025[0], endTimestamp: Y2025[1], myWxid: OWNER } }],
  ['getMyFootprintStats', { options: { beginTimestamp: 0, endTimestamp: 0, myWxid: OWNER } }],
  ['searchMessages', { keyword: 'garden', limit: 20, offset: 0 }],
  ['searchMessages', { keyword: 'Pumpkins', sessionId: ALICE, limit: 20, offset: 0 }],
  ['searchMessages', { keyword: 'GARDEN', limit: 50, offset: 0 }],
  ['searchMessages', { keyword: 'the', limit: 3, offset: 0 }],
  ['searchMessages', { keyword: 'the', limit: 3, offset: 3 }],
  ['searchMessages', { keyword: 'the', limit: 50, offset: 0, beginTimestamp: 1765000000, endTimestamp: 1765090000 }],
  ['searchMessages', { keyword: '', limit: 20, offset: 0 }],
  ['searchMessages', { keyword: '%', limit: 20, offset: 0 }],
  ['searchMessages', { keyword: 'garden', sessionId: 'wxid_not_a_contact', limit: 20, offset: 0 }],
  ['getVoiceData', { sessionId: BOB, createTime: voice.createTime, candidates: [BOB, OWNER], localId: voice.localId, svrId: String(voice.serverId) }],
  ['getVoiceData', { sessionId: BOB, createTime: 1, candidates: [BOB], localId: 0, svrId: 0 }],
  ['getVoiceDataBatch', { requests: [
    { session_id: BOB, create_time: voice.createTime, local_id: voice.localId, svr_id: String(voice.serverId), candidates: [BOB] },
    { session_id: ALICE, create_time: 1, local_id: 1, svr_id: 0, candidates: [ALICE] },
  ] }],
  ['getMediaSchemaSummary', { dbPath: db('message', 'media_0.db') }],
  ['resolveImageHardlink', { md5: image.md5, accountDir }],
  ['resolveImageHardlink', { md5: '00000000000000000000000000000000', accountDir }],
  ['resolveImageHardlinkBatch', { requests: [{ md5: image.md5, accountDir }, { md5: 'ffffffffffffffffffffffffffffffff' }] }],
  ['resolveVideoHardlinkMd5', { md5: video.md5, dbPath: db('hardlink', 'hardlink.db') }],
  ['resolveVideoHardlinkMd5Batch', { requests: [{ md5: video.md5, dbPath: db('hardlink', 'hardlink.db') }, { md5: image.md5 }] }],
  ['getEmoticonCdnUrl', { dbPath: db('emoticon', 'emoticon.db'), md5: sticker }],
  ['getEmoticonCaption', { dbPath: db('emoticon', 'emoticon.db'), md5: sticker }],
  ['getEmoticonCaptionStrict', { md5: sticker }],
  ['getSnsTimeline', { limit: 20, offset: 0, usernames: [], keyword: '', startTime: 0, endTime: 0 }],
  ['getSnsTimeline', { limit: 1, offset: 1, usernames: [], keyword: '', startTime: 0, endTime: 0 }],
  ['getSnsTimeline', { limit: 20, offset: 0, usernames: [ALICE], keyword: '', startTime: 0, endTime: 0 }],
  ['getSnsTimeline', { limit: 20, offset: 0, usernames: [], keyword: 'garden', startTime: 0, endTime: 0 }],
  ['getSnsTimeline', { limit: 20, offset: 0, usernames: [], keyword: 'frost', startTime: 0, endTime: 0 }],
  ['getSnsTimeline', { limit: 20, offset: 0, usernames: [], keyword: 'Saturday', startTime: 0, endTime: 0 }],
  ['getSnsTimeline', { limit: 20, offset: 0, usernames: [], keyword: 'Carol', startTime: 0, endTime: 0 }],
  ['getSnsTimeline', { limit: 20, offset: 0, usernames: [OWNER], keyword: '', startTime: 0, endTime: 0 }],
  ['getSnsAnnualStats', { beginTimestamp: Y2025[0], endTimestamp: Y2025[1] }],
  ['getSnsAnnualStats', { beginTimestamp: 0, endTimestamp: 0 }],
  ['getSnsAnnualStats', { beginTimestamp: 0, endTimestamp: Y2025[1] }],
  ['getSnsUsernames', {}],
  ['getSnsExportStats', { myWxid: OWNER }],
  // Writes, each followed by the reads that show the effect.
  ['checkMessageAntiRevokeTriggers', { sessionIds: [ALICE, GROUP, 'wxid_unknown'] }],
  ['installMessageAntiRevokeTriggers', { sessionIds: [ALICE, GROUP] }],
  ['checkMessageAntiRevokeTriggers', { sessionIds: [ALICE, GROUP] }],
  ['listTables', { kind: 'message', dbPath: db('message', 'message_2.db') }],
  ['uninstallMessageAntiRevokeTriggers', { sessionIds: [ALICE, GROUP] }],
  ['checkMessageAntiRevokeTriggers', { sessionIds: [ALICE, GROUP] }],
  ['listTables', { kind: 'message', dbPath: db('message', 'message_2.db') }],
  ['checkSnsBlockDeleteTrigger', {}],
  ['installSnsBlockDeleteTrigger', {}],
  ['checkSnsBlockDeleteTrigger', {}],
  ['uninstallSnsBlockDeleteTrigger', {}],
  ['checkSnsBlockDeleteTrigger', {}],
  ['updateMessage', { sessionId: ALICE, localId: 2, createTime: aliceMessage(2).createTime, newContent: 'Edited fixture text.' }],
  ['getMessageById', { sessionId: ALICE, localId: 2 }],
  ['deleteMessage', { sessionId: BOB, localId: 2, createTime: messagesOf(BOB).find((m) => m.localId === 2).createTime }],
  ['getMessageCount', { sessionId: BOB }],
  ['getMessageById', { sessionId: BOB, localId: 2 }],
  ['deleteSnsPost', { postId: String(spec.moments[2].tid) }],
  ['getSnsTimeline', { limit: 20, offset: 0, usernames: [], keyword: '', startTime: 0, endTime: 0 }],
  ['markAllSessionsRead', {}],
  ['getSessions', {}],
  ['close', {}],
  ['isConnected', {}],
  ['getSessions', {}],
]

const oracle = new LegacyOracle({ timeoutMs: 120_000 })
await oracle.start()
const records = []
try {
  for (const [type, payload] of requests) {
    const entry = { type, payload }
    try {
      entry.result = await oracle.call(type, payload)
    } catch (error) {
      entry.error = String(error?.message || error)
    }
    records.push(entry)
  }
} finally {
  await oracle.stop()
}

const variants = (p) => [p, p.replace(/\\/g, '/'), p.replace(/\\/g, '\\\\')].flatMap((v) => [v, encodeURIComponent(v)])
const replacements = [...variants(fixtureRoot).map((v) => [v, '<FIXTURE>']), ...variants(scratch).map((v) => [v, '<SCRATCH>']), ...variants(ROOT).map((v) => [v, '<ROOT>'])]
  .sort((a, b) => b[0].length - a[0].length)
let text = JSON.stringify(records, (key, value) => (typeof value === 'bigint' ? value.toString() : value))
for (const [from, to] of replacements) text = text.split(JSON.stringify(from).slice(1, -1)).join(JSON.stringify(to).slice(1, -1))
const leaks = [os.homedir(), os.userInfo().username].filter((v) => v.length >= 3 && text.includes(v))
fs.rmSync(scratch, { recursive: true, force: true })
if (leaks.length) throw new Error('record still contains machine-specific values')
fs.writeFileSync(out, JSON.stringify(normalise(JSON.parse(text)), null, 1) + '\n')
const failed = records.filter((r) => r.error || r.result?.success === false)
console.log(`${records.length} requests recorded (${failed.length} returned errors) -> ${path.relative(ROOT, out)}`)
for (const r of failed) console.log(`  ${r.type}: ${String(r.error || r.result?.error).slice(0, 120)}`)
