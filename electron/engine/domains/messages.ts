import type { EngineContext } from '../core/EngineCore'
import { encodeLegacyRow, type SqlValue } from '../core/legacyValues'
import { compareKeys, MessageTables, sortKeys, type MessageKey, type MessageTable } from './messageTables'

type Row = Record<string, string>

interface TableCursorState {
  table: MessageTable
  /** Keyset position: the (sort_seq, local_id, create_time) of the last row returned from this table. */
  after: MessageKey | null
  exhausted: boolean
}

/**
 * Page sizes of a message cursor, measured on the legacy engine against a real
 * profile: the first page is short so the chat view paints at once, and later
 * pages use the requested size clamped to a sane range.
 */
export const FIRST_PAGE_ROWS = 20
export const PAGE_ROWS_MIN = 50
export const PAGE_ROWS_MAX = 1000

interface MessageCursor {
  ascending: boolean
  batchSize: number
  /** Pages already returned; the first one uses FIRST_PAGE_ROWS. */
  pages: number
  begin: number
  end: number
  tables: TableCursorState[]
}

const DAY_FORMAT = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' })

/** Local calendar date (YYYY-MM-DD) of a Unix timestamp in seconds. */
export function localDate(seconds: number): string {
  return DAY_FORMAT.format(new Date(seconds * 1000))
}

const toInt = (value: unknown): number => {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : 0
}

/**
 * Sessions and per-chat messages: session list, table statistics, message
 * cursors, recent-message polling and message dates.
 *
 * Rows keep the legacy string encoding plus three derived fields:
 * `_db_path` and `table_name` (where the row lives) and `sender_username`
 * (the `Name2Id` entry for `real_sender_id`).
 */
export class MessagesDomain {
  readonly tables: MessageTables
  private cursors = new Map<number, MessageCursor>()
  private nextCursorId = 1

  constructor(private readonly ctx: EngineContext) {
    this.tables = new MessageTables(ctx)
    ctx.onClose(() => {
      this.cursors.clear()
      this.nextCursorId = 1
    })
  }

  // ------------------------------------------------------------ sessions

  async getSessions(): Promise<{ success: boolean; sessions?: Row[]; error?: string }> {
    return this.ctx.guard(() => {
      const sessionDb = this.ctx.account().layout.sessionDb
      const sessions = this.ctx.legacyRows(sessionDb, 'SELECT * FROM SessionTable ORDER BY sort_timestamp DESC')
      return { success: true, sessions }
    })
  }

  // ------------------------------------------------------------ statistics per table

  async getMessageTableStats(sessionId: string): Promise<{ success: boolean; tables?: Row[]; error?: string }> {
    return this.ctx.guard(() => {
      const tables = this.tables.tablesFor(sessionId).map((table) => {
        const stat = this.ctx.reader(table.dbPath)
          .prepare(`SELECT count(*) AS count, min(create_time) AS first_time, max(create_time) AS last_time FROM "${table.tableName}"`)
          .raw(true)
          .get() as SqlValue[]
        return encodeLegacyRow(['count', 'db_path', 'first_time', 'last_time', 'table_name'], [stat[0], table.dbPath, stat[1], stat[2], table.tableName])
      })
      return { success: true, tables }
    })
  }

  async getMessageTables(sessionId: string): Promise<{ success: boolean; tables?: Array<{ db_path: string; table_name: string }>; error?: string }> {
    return this.ctx.guard(() => ({
      success: true,
      tables: this.tables.tablesFor(sessionId).map((table) => ({ db_path: table.dbPath, table_name: table.tableName })),
    }))
  }

  private countFor(sessionId: string): number {
    let total = 0
    for (const table of this.tables.tablesFor(sessionId)) {
      total += Number(this.ctx.reader(table.dbPath).prepare(`SELECT count(*) FROM "${table.tableName}"`).pluck().get() as bigint)
    }
    return total
  }

  async getSessionMessageCounts(sessionIds: string[]): Promise<{ success: boolean; counts?: Record<string, number>; error?: string }> {
    return this.ctx.guard(() => {
      const counts: Record<string, number> = {}
      for (const id of Array.isArray(sessionIds) ? sessionIds : []) counts[id] = this.countFor(id)
      return { success: true, counts: sortKeys(counts) }
    })
  }

  async getMessageCounts(sessionIds: string[]): Promise<{ success: boolean; counts?: Record<string, number>; error?: string }> {
    return this.getSessionMessageCounts(sessionIds)
  }

  async getMessageCount(sessionId: string): Promise<{ success: boolean; count?: number; error?: string }> {
    return this.ctx.guard(() => ({ success: true, count: this.countFor(sessionId) }))
  }

  async getMessageDates(sessionId: string): Promise<{ success: boolean; dates?: string[]; error?: string }> {
    return this.ctx.guard(() => {
      const dates = new Set<string>()
      for (const table of this.tables.tablesFor(sessionId)) {
        const times = this.ctx.reader(table.dbPath).prepare(`SELECT DISTINCT create_time FROM "${table.tableName}"`).pluck().all() as bigint[]
        for (const time of times) dates.add(localDate(Number(time)))
      }
      return { success: true, dates: [...dates].sort() }
    })
  }

  // ------------------------------------------------------------ recent messages

  /**
   * Messages with `create_time >= minTime` in cursor order, at most `limit`.
   * The legacy engine returned only the cursor's 20-row first page whatever
   * the limit, so a push poll after a burst lost all but 20 messages.
   */
  async getNewMessages(sessionId: string, minTime: number, limit = 1000): Promise<{ success: boolean; messages?: Row[]; error?: string }> {
    return this.ctx.guard(() => {
      const max = Math.max(1, toInt(limit) || 1000)
      const merged: Array<{ row: Row; key: MessageKey }> = []
      for (const table of this.tables.tablesFor(sessionId)) {
        // Cursor order (sort_seq, local_id), as the legacy engine read new messages through a cursor.
        const { rows, keys } = this.tables.readRows(table, 'WHERE create_time >= ?', [toInt(minTime)], 'ORDER BY sort_seq ASC, local_id ASC', max, 0, 'both')
        rows.forEach((row, i) => merged.push({ row, key: [keys[i][1], keys[i][2], keys[i][0]] }))
      }
      merged.sort((a, b) => compareKeys(a.key, b.key))
      return { success: true, messages: merged.slice(0, max).map((entry) => entry.row) }
    })
  }

  // ------------------------------------------------------------ cursors

  async openMessageCursor(sessionId: string, batchSize: number, ascending: boolean, beginTimestamp: number, endTimestamp: number): Promise<{ success: boolean; cursor?: number; error?: string }> {
    return this.ctx.guard(() => {
      const cursor: MessageCursor = {
        ascending: Boolean(ascending),
        batchSize: Math.min(PAGE_ROWS_MAX, Math.max(PAGE_ROWS_MIN, toInt(batchSize) || 100)),
        pages: 0,
        begin: toInt(beginTimestamp),
        end: toInt(endTimestamp),
        tables: this.tables.tablesFor(sessionId).map((table) => ({ table, after: null, exhausted: false })),
      }
      const id = this.nextCursorId++
      this.cursors.set(id, cursor)
      return { success: true, cursor: id }
    })
  }

  async fetchMessageBatch(cursorId: number, projection?: string): Promise<{ success: boolean; rows?: any[]; hasMore?: boolean; error?: string }> {
    return this.ctx.guard(() => {
      const cursor = this.cursors.get(toInt(cursorId))
      if (!cursor) return { success: false, error: '游标不存在或已关闭' }
      const pageSize = cursor.pages === 0 ? FIRST_PAGE_ROWS : cursor.batchSize
      cursor.pages += 1
      const direction = cursor.ascending ? 'ASC' : 'DESC'
      const comparison = cursor.ascending ? '>' : '<'
      const candidates: Array<{ state: TableCursorState; row: Row; key: MessageKey }> = []
      for (const state of cursor.tables) {
        if (state.exhausted) continue
        const conditions: string[] = []
        const params: unknown[] = []
        if (cursor.begin > 0) { conditions.push('create_time >= ?'); params.push(cursor.begin) }
        if (cursor.end > 0) { conditions.push('create_time <= ?'); params.push(cursor.end) }
        if (state.after) {
          conditions.push(`(sort_seq, local_id) ${comparison} (?, ?)`)
          params.push(state.after[0], state.after[1])
        }
        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
        const { rows, keys } = this.tables.readRows(state.table, where, params,
          `ORDER BY sort_seq ${direction}, local_id ${direction}`, pageSize + 1, 0, 'both')
        if (rows.length === 0) state.exhausted = true
        // Cursor order is WeChat's display order, sort_seq, as the legacy engine
        // returned it; create_time can run backwards for edited or delayed rows.
        rows.forEach((row, i) => candidates.push({ state, row, key: [keys[i][1], keys[i][2], keys[i][0]] }))
      }
      candidates.sort((a, b) => (cursor.ascending ? compareKeys(a.key, b.key) : compareKeys(b.key, a.key)))
      const taken = candidates.slice(0, pageSize)
      for (const entry of taken) entry.state.after = entry.key
      const hasMore = candidates.length > taken.length
      if (!hasMore) for (const state of cursor.tables) state.exhausted = true
      const rows = projection === 'activity' || projection === 'words' ? project(taken.map((entry) => entry.row), projection) : taken.map((entry) => entry.row)
      return { success: true, rows, hasMore }
    })
  }

  async closeMessageCursor(cursorId: number): Promise<{ success: boolean; error?: string }> {
    this.cursors.delete(toInt(cursorId))
    return { success: true }
  }
}

// ------------------------------------------------------------ helpers




/** Text message types counted for word statistics: plain text and quoted text replies. */
const WORD_TYPES = new Set(['1', '244813135921'])

/**
 * Chart projections: drop columns that analytics scans never read, so large
 * media payloads and provenance fields do not cross the process boundary.
 */
function project(rows: Row[], projection: 'activity' | 'words'): Array<Record<string, string | undefined>> {
  const out: Array<Record<string, string | undefined>> = []
  for (const row of rows) {
    const localType = row.local_type
    if (projection === 'words' && !WORD_TYPES.has(String(Number.parseInt(localType || '0', 10)))) continue
    const base = { computed_is_send: row.computed_is_send, local_type: localType, sender_username: row.sender_username || undefined }
    out.push(projection === 'activity'
      ? { ...base, create_time: row.create_time }
      : { ...base, content: row.message_content || undefined })
  }
  return out
}
