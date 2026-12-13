import { existsSync } from 'node:fs'
import type { EngineContext } from '../core/EngineCore'
import type { SqlValue } from '../core/legacyValues'

/**
 * Message search over WeChat's own full-text index (docs/engine/specs/search.md).
 *
 * WeChat keeps a searchable copy of every text and app message in
 * `message/message_fts.db`: FTS5 tables `message_fts_v4_<n>` whose rows live
 * in the shadow tables `message_fts_v4_<n>_content` (columns `c0`…`c6`). The
 * index uses WeChat's private `MMFtsTokenizer`, which cannot be loaded here, so
 * the content tables are read directly and matched by substring; this is also
 * the matching the 1.x engine performed.
 */

const FTS_FILE = 'message_fts.db'
const CONTENT_TABLE = /^message_fts_v4_\d+_content$/
const DEFAULT_LIMIT = 50
const INT32_MAX = 2147483647

/** Shadow-table columns of one indexed message. */
const COLUMNS = {
  text: 'c0',
  localId: 'c1',
  sortSeq: 'c2',
  localType: 'c3',
  session: 'c4',
  sender: 'c5',
  createTime: 'c6',
} as const

interface Hit {
  text: string
  localId: bigint
  sortSeq: bigint
  localType: bigint
  session: bigint
  sender: bigint
  createTime: bigint
}

/** One search result, field for field as the 1.x engine returned it. */
export interface SearchRow {
  _session_id: string
  computed_is_send?: string
  content: string
  create_time: string
  is_send?: string
  local_id: string
  local_type: string
  real_sender_id: string
  sender_username: string
  sort_seq: string
}

type SearchResult = { success: boolean; messages?: SearchRow[]; error?: string }

const toBigInt = (value: SqlValue | undefined): bigint => {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value))
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim())
  return 0n
}

/** Non-negative integer argument; fractions are truncated and garbage becomes the fallback. */
function count(value: unknown, fallback: number): number {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.min(Math.trunc(number), INT32_MAX)
}

/** Newest first: sort_seq descending, then session and local id for a stable order. */
function newestFirst(a: Hit, b: Hit): number {
  if (a.sortSeq !== b.sortSeq) return a.sortSeq > b.sortSeq ? -1 : 1
  if (a.session !== b.session) return a.session < b.session ? -1 : 1
  return a.localId === b.localId ? 0 : a.localId < b.localId ? -1 : 1
}

export class SearchDomain {
  constructor(private readonly ctx: EngineContext) {}

  async searchMessages(
    keyword: string,
    sessionId = '',
    limit = DEFAULT_LIMIT,
    offset = 0,
    beginTimestamp = 0,
    endTimestamp = 0,
  ): Promise<SearchResult> {
    return this.ctx.guard(() => {
      const needle = String(keyword ?? '')
      const file = this.ctx.account().layout.path('message', FTS_FILE)
      if (!needle || !existsSync(file)) return { success: true, messages: [] }
      const db = this.ctx.reader(file)

      const names = new Map<bigint, string>()
      for (const [rowid, username] of db.prepare('SELECT rowid, username FROM name2id').raw(true).all() as SqlValue[][]) {
        names.set(toBigInt(rowid), String(username ?? ''))
      }
      let sessionFilter: bigint | null = null
      const session = String(sessionId ?? '').trim()
      if (session) {
        for (const [id, name] of names) if (name === session) sessionFilter = id
        if (sessionFilter === null) return { success: true, messages: [] }
      }

      const take = count(limit, DEFAULT_LIMIT)
      const skip = Math.max(0, Math.trunc(Number(offset) || 0))
      const begin = Math.max(0, Math.trunc(Number(beginTimestamp) || 0))
      const end = Math.max(0, Math.trunc(Number(endTimestamp) || 0))

      const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).pluck().all() as string[])
        .filter((name) => CONTENT_TABLE.test(name))
        .sort()
      const hits = this.collect(db, tables, needle, sessionFilter, begin, end, skip + take)
      const owner = this.ctx.account().wxid
      const messages = hits.slice(skip, skip + take).map((hit) => this.row(hit, names, owner))
      return { success: true, messages }
    })
  }

  /**
   * The newest `wanted` distinct messages across all content tables. Each table
   * is read newest first with a limit; a message indexed twice (the same
   * session and local id in two tables) is kept once, so a table whose limit
   * was reached is read again with a larger limit until enough distinct rows
   * are known.
   */
  private collect(
    db: ReturnType<EngineContext['reader']>,
    tables: string[],
    needle: string,
    session: bigint | null,
    begin: number,
    end: number,
    wanted: number,
  ): Hit[] {
    const where = [`instr(lower(${COLUMNS.text}), lower(?)) > 0`]
    const params: Array<string | bigint | number> = [needle]
    if (session !== null) { where.push(`${COLUMNS.session} = ?`); params.push(session) }
    if (begin > 0) { where.push(`${COLUMNS.createTime} >= ?`); params.push(begin) }
    if (end > 0) { where.push(`${COLUMNS.createTime} <= ?`); params.push(end) }
    const select = `SELECT ${Object.values(COLUMNS).join(', ')} FROM`
    const filter = `WHERE ${where.join(' AND ')} ORDER BY ${COLUMNS.sortSeq} DESC LIMIT ?`

    let budget = wanted
    for (;;) {
      const seen = new Map<string, Hit>()
      let truncated = false
      for (const table of tables) {
        const rows = db.prepare(`${select} "${table}" ${filter}`).raw(true).safeIntegers(true).all(...params, budget) as SqlValue[][]
        if (rows.length >= budget) truncated = true
        for (const [text, localId, sortSeq, localType, sessionId, sender, createTime] of rows) {
          const hit: Hit = {
            text: typeof text === 'string' ? text : Buffer.isBuffer(text) ? text.toString('utf8') : String(text ?? ''),
            localId: toBigInt(localId),
            sortSeq: toBigInt(sortSeq),
            localType: toBigInt(localType),
            session: toBigInt(sessionId),
            sender: toBigInt(sender),
            createTime: toBigInt(createTime),
          }
          const key = `${hit.session}:${hit.localId}`
          const known = seen.get(key)
          if (!known || newestFirst(hit, known) < 0) seen.set(key, hit)
        }
      }
      const hits = [...seen.values()].sort(newestFirst)
      if (!truncated || hits.length >= wanted) return hits
      budget *= 2
    }
  }

  private row(hit: Hit, names: Map<bigint, string>, owner: string): SearchRow {
    const sender = names.get(hit.sender) ?? ''
    const mine = sender && owner ? (sender === owner ? '1' : '0') : undefined
    const row: SearchRow = {
      _session_id: names.get(hit.session) ?? '',
      computed_is_send: mine,
      content: hit.text,
      create_time: String(hit.createTime),
      is_send: mine,
      local_id: String(hit.localId),
      local_type: String(hit.localType),
      real_sender_id: String(hit.sender),
      sender_username: sender,
      sort_seq: String(hit.sortSeq),
    }
    if (mine === undefined) {
      delete row.computed_is_send
      delete row.is_send
    }
    return row
  }
}
