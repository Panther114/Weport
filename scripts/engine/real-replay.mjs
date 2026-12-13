#!/usr/bin/env node
/**
 * Real-profile differential test of the v2 engine against the legacy engine.
 *
 * Run through the bridge, which supplies the saved account key:
 *   npx electron scripts/engine/real-profile-bridge.cjs scripts/engine/real-replay.mjs
 *
 * The account's databases are copied twice under .cache/private-accounts/ (one
 * copy per engine, so writes in the request list cannot influence the other
 * engine). Both engines then receive the same requests in lockstep:
 *
 * - every request of both fixture goldens, with the fixture chats replaced by
 *   the busiest real chats of the same kind, the fixture owner by the real
 *   owner, and fixture paths by the copy;
 * - complete cursor walks over the busiest chats in both directions;
 * - message search with generic keywords.
 *
 * Privacy: only request types, counts, JSON paths, value kinds, string lengths
 * and short hashes are printed or written. No message text, name or username
 * leaves the process. The detail file goes to .ui-probe/oracle/ (gitignored),
 * and the private copies are deleted at the end.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { LegacyOracle } from './legacy-oracle.mjs'
import { normalise } from './ipc-normalise.mjs'
import { copyAccount, findAccountDir, readBridgeInput, removePrivateCopy } from './real-profile.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
// Both engines use the machine's own time zone, as in the app. TZ is cleared
// because the legacy DLL's C runtime cannot parse IANA names such as
// Asia/Shanghai and silently falls back to UTC.
delete process.env.TZ
const Database = createRequire(path.join(ROOT, 'package.json'))('better-sqlite3-multiple-ciphers')
const onlyType = process.argv.find((arg) => arg.startsWith('--type='))?.slice(7) || ''
// --walk-only: only the cursor walks, followed by an analysis of ordering and
// flag rules that prints which hypotheses hold (counts only).
const walkOnly = process.argv.includes('--walk-only')
const walkRows = []

const input = readBridgeInput()
const source = findAccountDir(input.dbPath, input.wxid)

// ---- engine bundle
const buildDir = path.join(ROOT, '.cache', 'engine-build')
await build({
  stdin: {
    contents: `export { createEngine } from './electron/engine/core/createEngine'; export { dispatch } from './electron/engine/host/dispatch'; export * from './electron/engine/testing/fixture/defaultAccount'; export { messageTableName } from './electron/engine/domains/messageTables'`,
    resolveDir: ROOT, loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: path.join(buildDir, 'real-replay.cjs'), logLevel: 'silent',
  external: ['better-sqlite3-multiple-ciphers', 'electron'],
})
const v2 = await import(pathToFileURL(path.join(buildDir, 'real-replay.cjs')).href + `?t=${Date.now()}`)

// ---- private copies (B is a byte copy of A, so both engines start identical)
const copyA = copyAccount(source, 'real-replay-legacy')
const copyB = path.join(path.dirname(path.dirname(copyA)) + '-v2', path.basename(copyA))
fs.rmSync(path.dirname(copyB), { recursive: true, force: true })
fs.cpSync(copyA, copyB, { recursive: true })

const profileDir = path.join(path.dirname(path.dirname(copyA)), 'profile')
fs.mkdirSync(profileDir, { recursive: true })
const failures = []
const stats = new Map()
// Documented intentional differences (docs/engine/differences.json), matched
// against the synthetic request as in host-replay.
const differenceFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'engine', 'differences.json'), 'utf8'))
const allow = differenceFile.hostDifferences || []
// Real-profile differences accepted by path: { type, path, reason }, `path` a
// regular expression over the redacted difference path. A result passes when
// every differing path matches a rule of its type.
const realAllow = differenceFile.realDifferences || []
let detailFile = ''
let oracle
let engine
try {
  // ---- choose real chats by message volume
  const storage = path.join(copyA, 'db_storage')
  const open = (file) => {
    const db = new Database(file, { readonly: true })
    db.pragma(`cipher='sqlcipher'`); db.pragma('legacy=4'); db.pragma(`hexkey='${input.key}'`)
    return db
  }
  const sessions = open(path.join(storage, 'session', 'session.db'))
  const usernames = sessions.prepare('SELECT username FROM SessionTable').pluck().all()
  sessions.close()
  const counts = new Map()
  for (const name of fs.readdirSync(path.join(storage, 'message')).filter((n) => /^(biz_)?message_\d+\.db$/.test(n))) {
    const db = open(path.join(storage, 'message', name))
    const tables = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg\\_%' ESCAPE '\\'`).pluck().all())
    for (const user of usernames) {
      const table = v2.messageTableName(user)
      if (tables.has(table)) counts.set(user, (counts.get(user) || 0) + db.prepare(`SELECT count(*) FROM "${table}"`).pluck().get())
    }
    db.close()
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([user]) => user)
  const isGroup = (u) => u.endsWith('@chatroom')
  const isOfficial = (u) => u.startsWith('gh_')
  const privates = ranked.filter((u) => !isGroup(u) && !isOfficial(u) && !u.startsWith('@'))
  const pick = (list, i) => list[Math.min(i, list.length - 1)] || ''
  const owner = path.basename(source).match(/^(wxid_[^_]+)/i)?.[1] || path.basename(source).replace(/_[0-9a-f]{4}$/i, '')
  const people = {
    [v2.ALICE]: pick(privates, 0), [v2.BOB]: pick(privates, 1), [v2.CAROL]: pick(privates, 2),
    [v2.GROUP]: pick(ranked.filter(isGroup), 0), [v2.OFFICIAL]: pick(ranked.filter(isOfficial), 0), [v2.OWNER]: owner,
  }
  console.log(`chats with messages: ${ranked.length}; chosen kinds: ${Object.values(people).filter(Boolean).length}/6`)

  // ---- request list
  const fixtureAccount = 'wxid_fixtureowner_f1a2'
  const replacements = [
    ...Object.entries(people).flatMap(([from, to]) => (to ? [[v2.messageTableName(from), v2.messageTableName(to)], [from, to]] : [])),
  ].sort((a, b) => b[0].length - a[0].length)
  const translate = (value, account) => {
    if (typeof value === 'string') {
      let out = value.split(`<FIXTURE>\\${fixtureAccount}`).join(account).split(`<FIXTURE>/${fixtureAccount}`).join(account)
      out = out.split('<ROOT>').join(ROOT).split('<PROFILE>').join(profileDir)
      for (const [from, to] of replacements) out = out.split(from).join(to)
      if (/^[0-9a-f]{64}$/.test(out)) out = input.key
      return out
    }
    if (Array.isArray(value)) return value.map((item) => translate(item, account))
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [translate(k, account), translate(v, account)]))
    return value
  }
  const golden = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, 'electron', 'engine', 'testing', 'golden', name), 'utf8'))
  const requests = [
    ...golden('host-trace.json').map((entry) => ({ type: entry.type, payload: entry.payload, recorded: entry.result, source: 'trace' })),
  ]
  // Cursor walks and search, inserted before the trace's final close.
  const extra = []
  const batchSizes = (process.argv.find((arg) => arg.startsWith('--batch='))?.slice(8) || '200').split(',').map(Number)
  for (const user of [...new Set(Object.values(people).filter(Boolean))].filter((u) => u !== owner)) {
    for (const batchSize of batchSizes) {
      for (const ascending of [true, false]) {
        extra.push({ type: 'openMessageCursor', payload: { sessionId: user, batchSize, ascending, beginTimestamp: 0, endTimestamp: 0 }, walk: true })
      }
    }
  }
  for (const [keyword, beginTimestamp, endTimestamp] of [['OK', 0, 0], ['', 0, 0], ['哈哈', 1735660800, 1767196799], ['哈哈', 1767196800, 0], ['ok', 0, 1767196799]]) {
    extra.push({ type: 'searchMessages', payload: { keyword, sessionId: '', limit: 50, offset: 0, beginTimestamp, endTimestamp } })
  }
  extra.push({ type: 'searchMessages', payload: { keyword: '的', sessionId: 'wxid_not_a_contact', limit: 50, offset: 0, beginTimestamp: 0, endTimestamp: 0 } })
  for (const keyword of ['的', '好', '哈哈', 'ok', '1', 'http']) {
    extra.push({ type: 'searchMessages', payload: { keyword, sessionId: '', limit: 50, offset: 0, beginTimestamp: 0, endTimestamp: 0 } })
    extra.push({ type: 'searchMessages', payload: { keyword, sessionId: people[v2.ALICE], limit: 20, offset: 0, beginTimestamp: 0, endTimestamp: 0 } })
  }
  // Absent tables and files, in an existing shard and a missing one.
  const shard0 = '<FIXTURE>\\' + fixtureAccount + '\\db_storage\\message\\message_0.db'
  const missingShard = '<FIXTURE>\\' + fixtureAccount + '\\db_storage\\message\\message_97.db'
  for (const dbPath of [shard0, missingShard]) {
    extra.push({ type: 'getTableSchema', payload: { kind: 'message', dbPath, tableName: 'Msg_absent' }, source: 'absent' })
    extra.push({ type: 'getMessageTableColumns', payload: { dbPath, tableName: 'Msg_absent' }, source: 'absent' })
    extra.push({ type: 'getMessageMeta', payload: { dbPath, tableName: 'Msg_absent', limit: 4, offset: 0 }, source: 'absent' })
    extra.push({ type: 'getMessageTableTimeRange', payload: { dbPath, tableName: 'Msg_absent' }, source: 'absent' })
    extra.push({ type: 'listTables', payload: { kind: 'message', dbPath }, source: 'absent' })
  }
  const closeIndex = requests.findLastIndex((r) => r.type === 'close')
  requests.splice(closeIndex >= 0 ? closeIndex : requests.length, 0, ...extra)
  requests.push(...golden('host-direct.json').map((entry) => ({ type: entry.type, payload: entry.payload, recorded: entry.result, source: 'direct' })))
  if (walkOnly) requests.splice(0, requests.length, { type: 'open', payload: { accountDir: '<FIXTURE>\\' + fixtureAccount, hexKey: input.key } }, ...extra.filter((r) => r.walk))

  // ---- redaction
  const hash = (text) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 8)
  const privateKey = (key) => /wxid_|@chatroom|^gh_|\d{4,}|[^\x00-\x7f]/.test(key)
  const shape = (value) => {
    if (value === null || value === undefined) return String(value)
    if (typeof value === 'string') return /^-?\d+(\.\d+)?$/.test(value) ? `num-str(${value})` : `str(len=${value.length},#${hash(value)})`
    if (typeof value === 'number' || typeof value === 'boolean') return `${typeof value}(${value})`
    if (Array.isArray(value)) return `array(${value.length})`
    return `object(${Object.keys(value).length})`
  }
  const differences = (a, b, at = '$', out = [], cap = 14) => {
    if (out.length >= cap) return out
    const sameKind = typeof a === typeof b && Array.isArray(a) === Array.isArray(b) && (a === null) === (b === null)
    if (sameKind && a && typeof a === 'object') {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])]
      for (const key of keys) {
        const label = Array.isArray(a) ? `[${key}]` : `.${privateKey(key) ? `<key#${hash(key)}>` : key}`
        if (!(key in a) || !(key in b)) out.push(`${at}${label}: ${key in a ? 'missing in v2' : 'extra in v2'}`)
        else differences(a[key], b[key], at + label, out, cap)
        if (out.length >= cap) break
      }
      return out
    }
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${at}: legacy ${shape(a)} vs v2 ${shape(b)}`)
    return out
  }

  // ---- lockstep run
  oracle = new LegacyOracle({ timeoutMs: 300_000 })
  await oracle.start()
  engine = v2.createEngine()
  const cursorA = new Map()
  const cursorB = new Map()
  const canonical = (value, account) => {
    const text = JSON.stringify(value === undefined ? null : value, (k, v) => (typeof v === 'bigint' ? v.toString() : v))
    return normalise(JSON.parse(text.split(JSON.stringify(account).slice(1, -1)).join('<ACCOUNT>').split(account.replace(/\\/g, '/')).join('<ACCOUNT>')))
  }
  const record = (type, index, legacy, mine, request, searchAll) => {
    const masked = (value) => (type === 'openMessageCursor' && value && typeof value === 'object' && 'cursor' in value ? { ...value, cursor: '<CURSOR>' } : value)
    const a = canonical(masked(legacy), copyA)
    const b = canonical(masked(mine), copyB)
    const stat = stats.get(type) || { pass: 0, fail: 0, missing: 0 }
    const allowed = request?.source && allow.find((rule) => (rule.type === '*' || rule.type === type)
      && (!rule.payload || new RegExp(rule.payload).test(JSON.stringify(request.payload)))
      && (!rule.expected || new RegExp(rule.expected).test(JSON.stringify(a)))
      && (!rule.actual || new RegExp(rule.actual).test(JSON.stringify(b))))
    // getNewMessages: the legacy engine stopped at its 20-row first cursor page
    // (docs/engine/specs/messages.md); v2 must return the same rows first.
    const newMessagesPrefix = type === 'getNewMessages' && Array.isArray(a?.messages) && Array.isArray(b?.messages)
      && a.messages.length === 20 && b.messages.length > 20
      && JSON.stringify(b.messages.slice(0, 20)) === JSON.stringify(a.messages)
    // group_sender_count: the legacy engine summed shard-local sender ids, so a
    // member present in several shards counted more than once; v2 counts
    // distinct usernames (docs/engine/specs/lookups.md). Only that field, and
    // only downward, may differ.
    const withoutSenders = (value) => JSON.stringify(value, (key, v) => (key === 'group_sender_count' ? 0 : v))
    const senderDiffs = []
    JSON.stringify(a, function (key, v) { if (key === 'group_sender_count') senderDiffs.push([this, v]); return v })
    const senderCountFix = /^getSessionMessageTypeStats/.test(type) && withoutSenders(a) === withoutSenders(b)
      && JSON.stringify(b).match(/"group_sender_count":\d+/g)?.every((entry, i) => Number(entry.split(':')[1]) <= Number(senderDiffs[i]?.[1] ?? -1))
    // getSnsAnnualStats: the legacy engine ordered equal like counts in hash
    // order; v2 orders them by username. Only names inside the lowest-count
    // group of topLikers may differ.
    const tieOnly = type === 'getSnsAnnualStats' && (() => {
      const la = a?.data?.topLikers; const lb = b?.data?.topLikers
      if (!Array.isArray(la) || !Array.isArray(lb) || la.length !== lb.length) return false
      const rest = (v) => JSON.stringify({ ...v, data: { ...v.data, topLikers: v.data.topLikers.map((x) => x.count) } })
      if (rest(a) !== rest(b)) return false
      const low = Math.min(...la.map((x) => x.count))
      return la.every((x, i) => x.username === lb[i].username || x.count === low)
    })()
    // Phrase lists: the legacy engine ordered equal counts in hash order and cut
    // the list inside a tie. Counts must agree position by position, and every
    // phrase above the lowest count must be present on both sides.
    const phraseKeys = ['phrases', 'myPhrases', 'friendPhrases', 'topPhrases']
    const phraseTies = (va, vb) => phraseKeys.every((key) => {
      const la = va?.data?.[key]; const lb = vb?.data?.[key]
      if (!Array.isArray(la) || !Array.isArray(lb)) return la === lb || JSON.stringify(la) === JSON.stringify(lb)
      if (la.map((x) => x.count).join() !== lb.map((x) => x.count).join()) return false
      const low = Math.min(...la.map((x) => x.count))
      const above = (list) => list.filter((x) => x.count > low).map((x) => `${x.count}:${x.phrase}`).sort().join('\n')
      return above(la) === above(lb)
    })
    const withoutPhrases = (value) => JSON.stringify(value, (key, v) => (phraseKeys.includes(key) ? null : v))
    const pathRules = realAllow.filter((rule) => rule.type === '*' || rule.type === type)
    const pathsAllowed = (va, vb) => {
      const paths = differences(va, vb, '$', [], 100000).map((entry) => entry.split(':')[0])
      return paths.length > 0 && paths.every((p) => pathRules.some((rule) => new RegExp(rule.path).test(p)))
    }
    const searchOk = type === 'searchMessages' && Array.isArray(searchAll) && Array.isArray(a?.messages) && Array.isArray(b?.messages) && (() => {
      const all = canonical(searchAll, copyB)
      const keyOf = (row) => `${row._session_id}#${row.local_id}#${row.sort_seq}`
      const byKey = new Map(all.map((row) => [keyOf(row), JSON.stringify(row)]))
      // Order is checked on the raw values; the canonical form masks recent times.
      const ordered = searchAll.every((row, i) => i === 0 || BigInt(searchAll[i - 1].sort_seq) >= BigInt(row.sort_seq))
      const skip = Number(request?.payload?.offset || 0)
      const take = Number(request?.payload?.limit || 50)
      const slice = JSON.stringify(all.slice(skip, skip + take)) === JSON.stringify(b.messages)
      const contained = a.messages.every((row) => byKey.get(keyOf(row)) === JSON.stringify(row))
      // An exhausted legacy search (fewer rows than asked, first page) must equal v2's full list.
      const complete = !(skip === 0 && a.messages.length < take) || all.length === a.messages.length
      return ordered && slice && contained && complete && a.success === b.success
    })()
    const phraseOk = phraseKeys.some((key) => a?.data?.[key] !== undefined) && phraseTies(a, b)
    const realAllowed = pathRules.length > 0 && (
      pathsAllowed(a, b) || (phraseOk && (withoutPhrases(a) === withoutPhrases(b) || pathsAllowed(JSON.parse(withoutPhrases(a)), JSON.parse(withoutPhrases(b)))))
    ) || (phraseOk && withoutPhrases(a) === withoutPhrases(b))
    if (JSON.stringify(a) === JSON.stringify(b) || allowed || newMessagesPrefix || senderCountFix || tieOnly || realAllowed || searchOk) stat.pass += 1
    else if (typeof mine?.__error === 'string' && mine.__error.startsWith('engine method not implemented')) stat.missing += 1
    else {
      stat.fail += 1
      // The request is the synthetic fixture request (invented data); walks and
      // searches carry generic parameters only.
      // Engine error texts are kept, with account paths already masked and any
      // remaining username-like token replaced.
      const errorText = (value) => (value && typeof value === 'object' && typeof (value.error ?? value.__error) === 'string'
        ? String(value.error ?? value.__error).replace(/wxid_[A-Za-z0-9_-]+|[A-Za-z0-9_-]+@chatroom|gh_[A-Za-z0-9_]+/g, '<USER>').replace(/[A-Z]:\\[^\s"]*/gi, '<PATH>').slice(0, 160)
        : undefined)
      failures.push({ index, type, request: request?.source ? request.payload : null, legacyError: errorText(a), v2Error: errorText(b), differences: differences(a, b), unmatched: pathRules.length ? differences(a, b, '$', [], 100000).filter((entry) => !pathRules.some((rule) => new RegExp(rule.path).test(entry.split(':')[0]))).slice(0, 14) : undefined })
    }
    stats.set(type, stat)
  }
  const both = async (type, payloadA, payloadB) => {
    let legacy
    try { legacy = await oracle.call(type, payloadA) } catch (error) { legacy = { __error: String(error.message || error) } }
    const response = await v2.dispatch(engine, type, payloadB)
    return [legacy, 'error' in response ? { __error: response.error } : response.result]
  }
  for (const [index, request] of requests.entries()) {
    let payloadA = translate(request.payload, copyA)
    let payloadB = translate(request.payload, copyB)
    if ((request.type === 'fetchMessageBatch' || request.type === 'closeMessageCursor') && request.payload?.cursor !== undefined) {
      payloadA = { ...payloadA, cursor: cursorA.get(request.payload.cursor) ?? request.payload.cursor }
      payloadB = { ...payloadB, cursor: cursorB.get(request.payload.cursor) ?? request.payload.cursor }
    }
    const [legacy, mine] = await both(request.type, payloadA, payloadB)
    // searchMessages: the legacy engine filled each page unevenly from its FTS
    // tables, so its pages are not slices of one ordered list. v2's full list is
    // fetched as well: every legacy row must occur in it unchanged, and v2's page
    // must be the requested slice of it (docs/engine/specs/search.md).
    let searchAll
    if (request.type === 'searchMessages' && Array.isArray(mine?.messages)) {
      const response = await v2.dispatch(engine, 'searchMessages', { ...payloadB, limit: 1_000_000, offset: 0 })
      searchAll = response.result?.messages
    }
    if (request.type === 'openMessageCursor' && request.recorded?.cursor !== undefined) {
      cursorA.set(request.recorded.cursor, legacy?.cursor)
      cursorB.set(request.recorded.cursor, mine?.cursor)
    }
    if (!onlyType || onlyType === request.type) record(request.type, index, legacy, mine, request, searchAll)
    if (request.walk && legacy?.cursor !== undefined && mine?.cursor !== undefined) {
      for (let batch = 0; batch < 400; batch += 1) {
        const [pageA, pageB] = await both('fetchMessageBatch', { cursor: legacy.cursor }, { cursor: mine.cursor })
        if (walkOnly) walkRows.push({ walk: index, batchSize: request.payload.batchSize, ascending: request.payload.ascending, legacy: pageA?.rows || [], mine: pageB?.rows || [] })
        if (!onlyType || onlyType === 'fetchMessageBatch(walk)') record('fetchMessageBatch(walk)', index, pageA, pageB)
        if (!pageA?.hasMore && !pageB?.hasMore) break
      }
      await both('closeMessageCursor', { cursor: legacy.cursor }, { cursor: mine.cursor })
    }
  }
  await engine.close()
  await oracle.stop()
  if (walkOnly) analyseWalks(walkRows, owner)

  fs.mkdirSync(path.join(ROOT, '.ui-probe', 'oracle'), { recursive: true })
  detailFile = path.join(ROOT, '.ui-probe', 'oracle', 'real-replay.json')
  fs.writeFileSync(detailFile, JSON.stringify({ recordedAt: new Date().toISOString(), failures }, null, 2))
} catch (error) {
  // Report the failure itself; cleanup errors below must not hide it.
  console.error(`real replay failed: ${error?.stack || error}`)
  process.exitCode = 1
} finally {
  // The legacy host and the v2 engine hold the copies open until they stop.
  await engine?.close().catch(() => {})
  await oracle?.stop().catch(() => {})
  removePrivateCopy(copyA)
  removePrivateCopy(copyB)
}

function analyseWalks(pages, owner) {
  const walks = new Map()
  for (const page of pages) {
    const walk = walks.get(page.walk) || { ascending: page.ascending, legacy: [], mine: [], sizes: [] }
    walk.batchSize ??= page.batchSize
    walk.sizes.push(page.legacy.length === page.mine.length ? page.legacy.length : `${page.legacy.length}/${page.mine.length}`)
    walk.legacy.push(...page.legacy); walk.mine.push(...page.mine)
    walks.set(page.walk, walk)
  }
  const id = (r) => `${path.basename(String(r._db_path))}|${r.table_name}|${r.local_id}`
  const big = (v) => BigInt(v || 0)
  const orders = {
    'create_time,sort_seq,local_id': (a, b) => cmp([big(a.create_time), big(a.sort_seq), big(a.local_id)], [big(b.create_time), big(b.sort_seq), big(b.local_id)]),
    'sort_seq,local_id': (a, b) => cmp([big(a.sort_seq), big(a.local_id)], [big(b.sort_seq), big(b.local_id)]),
    'create_time,local_id': (a, b) => cmp([big(a.create_time), big(a.local_id)], [big(b.create_time), big(b.local_id)]),
    'sort_seq,create_time': (a, b) => cmp([big(a.sort_seq), big(a.create_time)], [big(b.sort_seq), big(b.create_time)]),
    'shard order then local_id': (a, b) => cmp([shard(a), big(a.local_id)], [shard(b), big(b.local_id)]),
    'shard order then sort_seq': (a, b) => cmp([shard(a), big(a.sort_seq)], [shard(b), big(b.sort_seq)]),
  }
  function shard(r) { const m = /(biz_)?message_(\d+)\.db$/.exec(String(r._db_path).replace(/\\/g, '/')); return BigInt(m ? Number(m[2]) + (m[1] ? 1000 : 0) : 0) }
  function cmp(x, y) { for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0 }
  let n = 0
  for (const walk of walks.values()) {
    n += 1
    const sign = walk.ascending ? 1 : -1
    const sameSet = walk.legacy.length === walk.mine.length && new Set(walk.legacy.map(id)).size === new Set([...walk.legacy, ...walk.mine].map(id)).size
    const report = { walk: n, batchSize: walk.batchSize, ascending: walk.ascending, legacyRows: walk.legacy.length, v2Rows: walk.mine.length, sameRowSet: sameSet, legacyDuplicates: walk.legacy.length - new Set(walk.legacy.map(id)).size }
    for (const [name, order] of Object.entries(orders)) {
      let violations = 0
      for (let i = 1; i < walk.legacy.length; i += 1) if (sign * order(walk.legacy[i - 1], walk.legacy[i]) > 0) violations += 1
      report[`legacy violates ${name}`] = violations
    }
    const byId = new Map(walk.mine.map((r) => [id(r), r]))
    const pairs = {}
    let ownerRule = 0; let statusRule = 0; let flagged = 0
    for (const row of walk.legacy) {
      const other = byId.get(id(row))
      if (row.computed_is_send === '1') flagged += 1
      if ((row.computed_is_send === '1') === (row.sender_username === owner)) ownerRule += 1
      if ((row.computed_is_send === '1') === (row.status === '2')) statusRule += 1
      if (!other) continue
      for (const column of ['WCDB_CT_message_content', 'WCDB_CT_source', 'computed_is_send', 'is_send', 'download_status', 'local_type', 'status']) {
        if (row[column] !== other[column]) {
          const key = `${column}: legacy ${row[column]} / v2 ${other[column]}${column.startsWith('WCDB') ? ` (local_type ${Number(BigInt(row.local_type || 0) & 0xffffffffn)})` : ''}`
          pairs[key] = (pairs[key] || 0) + 1
        }
      }
      const contentSame = row.message_content === other.message_content
      if (!contentSame) pairs[`message_content differs (CT legacy ${row.WCDB_CT_message_content})`] = (pairs[`message_content differs (CT legacy ${row.WCDB_CT_message_content})`] || 0) + 1
    }
    let v2Violations = 0
    for (let i = 1; i < walk.mine.length; i += 1) if (sign * orders['sort_seq,local_id'](walk.mine[i - 1], walk.mine[i]) > 0) v2Violations += 1
    report['v2 violates sort_seq,local_id'] = v2Violations
    const first = walk.legacy.findIndex((row, i) => id(row) !== id(walk.mine[i] || {}))
    if (first >= 0) {
      const keyOf = (r) => r && `${path.basename(String(r._db_path))} seq=${r.sort_seq} id=${r.local_id} t=${r.create_time}`
      report.firstMismatch = { at: first, legacy: [walk.legacy[first - 1], walk.legacy[first], walk.legacy[first + 1]].map(keyOf), v2: [walk.mine[first - 1], walk.mine[first], walk.mine[first + 1]].map(keyOf) }
    }
    report.pageSizes = walk.sizes.join(',').slice(0, 400)
    report.flaggedSent = flagged
    report['flag agrees with sender==owner'] = ownerRule
    report['flag agrees with status==2'] = statusRule
    report.columnPairs = pairs
    console.log(JSON.stringify(report))
  }
}

let pass = 0; let fail = 0; let missing = 0
console.log('\ntype'.padEnd(36) + 'pass  fail  missing')
for (const [type, stat] of [...stats.entries()].sort()) {
  pass += stat.pass; fail += stat.fail; missing += stat.missing
  console.log(type.padEnd(35) + String(stat.pass).padStart(4) + String(stat.fail).padStart(6) + String(stat.missing).padStart(9))
}
console.log(`\nTOTAL pass ${pass}, fail ${fail}, not implemented ${missing}`)
console.log(`redacted differences: ${detailFile ? path.relative(ROOT, detailFile) : 'none'}`)
process.exit(fail === 0 ? 0 : 1)
