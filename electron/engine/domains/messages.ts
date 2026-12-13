import type { EngineContext } from '../core/EngineCore'
import { encodeLegacyRow, type SqlValue } from '../core/legacyValues'
import { MessageTables, type MessageTable } from './messageTables'

type Row = Record<string, string>

interface TableCursorState {
  table: MessageTable
  /** Keyset position: the (create_time, sort_seq, local_id) of the last row returned from this table. */
  after: [bigint, bigint, bigint] | null
  exhausted: boolean
}

interface MessageCursor {
  ascending: boolean
  batchSize: number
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

  // ------------------------------------------------------------ row reading

  /** Reads rows of one message table and adds the derived fields. */
  private readRows(table: MessageTable, whereSql: string, params: unknown[], orderSql: string, limit: number): { rows: Row[]; keys: Array<[bigint, bigint, bigint]> } {
    const sql = `SELECT *, create_time AS __t, sort_seq AS __s, local_id AS __l FROM "${table.tableName}" ${whereSql} ${orderSql} LIMIT ?`
    const statement = this.ctx.reader(table.dbPath).prepare(sql)
    const columns = statement.columns().map((column) => column.name)
    const senderIndex = columns.indexOf('real_sender_id')
    const values = statement.raw(true).all(...params, limit) as SqlValue[][]
    const rows: Row[] = []
    const keys: Array<[bigint, bigint, bigint]> = []
    const visible = columns.length - 3
    for (const value of values) {
      const row = encodeLegacyRow(columns.slice(0, visible), value.slice(0, visible))
      row._db_path = table.dbPath
      row.table_name = table.tableName
      row.sender_username = this.tables.senderName(table.dbPath, senderIndex >= 0 ? (value[senderIndex] as bigint | null) : null)
      rows.push(sortKeys(row))
      keys.push([asBig(value[visible]), asBig(value[visible + 1]), asBig(value[visible + 2])])
    }
    return { rows, keys }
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

  async getMessageTables(sessionId: string): Promise<{ success: boolean; tables?: Array<{ dbPath: string; tableName: string }>; error?: string }> {
    return this.ctx.guard(() => ({
      success: true,
      tables: this.tables.tablesFor(sessionId).map((table) => ({ dbPath: table.dbPath, tableName: table.tableName })),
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

  /** Messages with `create_time >= minTime`, oldest first, at most `limit`. */
  async getNewMessages(sessionId: string, minTime: number, limit = 1000): Promise<{ success: boolean; messages?: Row[]; error?: string }> {
    return this.ctx.guard(() => {
      const max = Math.max(1, toInt(limit) || 1000)
      const merged: Array<{ row: Row; key: [bigint, bigint, bigint] }> = []
      for (const table of this.tables.tablesFor(sessionId)) {
        const { rows, keys } = this.readRows(table, 'WHERE create_time >= ?', [toInt(minTime)], 'ORDER BY create_time ASC, sort_seq ASC, local_id ASC', max)
        rows.forEach((row, i) => merged.push({ row, key: keys[i] }))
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
        batchSize: Math.max(1, toInt(batchSize) || 100),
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
      const direction = cursor.ascending ? 'ASC' : 'DESC'
      const comparison = cursor.ascending ? '>' : '<'
      const candidates: Array<{ state: TableCursorState; row: Row; key: [bigint, bigint, bigint] }> = []
      for (const state of cursor.tables) {
        if (state.exhausted) continue
        const conditions: string[] = []
        const params: unknown[] = []
        if (cursor.begin > 0) { conditions.push('create_time >= ?'); params.push(cursor.begin) }
        if (cursor.end > 0) { conditions.push('create_time <= ?'); params.push(cursor.end) }
        if (state.after) {
          conditions.push(`(create_time, sort_seq, local_id) ${comparison} (?, ?, ?)`)
          params.push(...state.after)
        }
        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
        const { rows, keys } = this.readRows(state.table, where, params,
          `ORDER BY create_time ${direction}, sort_seq ${direction}, local_id ${direction}`, cursor.batchSize + 1)
        if (rows.length === 0) state.exhausted = true
        rows.forEach((row, i) => candidates.push({ state, row, key: keys[i] }))
      }
      candidates.sort((a, b) => (cursor.ascending ? compareKeys(a.key, b.key) : compareKeys(b.key, a.key)))
      const taken = candidates.slice(0, cursor.batchSize)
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

function asBig(value: SqlValue | undefined): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number') return BigInt(Math.trunc(value))
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value)
  return 0n
}

function compareKeys(a: [bigint, bigint, bigint], b: [bigint, bigint, bigint]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return 0
}

function sortKeys<T extends Record<string, unknown>>(record: T): T {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) out[key] = record[key]
  return out as T
}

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
    const base = { local_type: localType, sender_username: row.sender_username || undefined }
    out.push(projection === 'activity'
      ? { ...base, create_time: row.create_time }
      : { ...base, content: row.message_content || undefined })
  }
  return out
}
