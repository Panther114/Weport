import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { EngineContext } from '../core/EngineCore'
import { encodeLegacyRow, type SqlValue } from '../core/legacyValues'

/** One per-chat message table inside one message shard. */
export interface MessageTable {
  dbPath: string
  tableName: string
}

/** Ordering key of a message row: (create_time, sort_seq, local_id). */
export type MessageKey = [bigint, bigint, bigint]

export type LegacyRow = Record<string, string>

/**
 * Which "sent by the owner" flags a row carries, as the legacy engine did per
 * request: message pages and cursors carry `is_send` and `computed_is_send`,
 * single-message lookups only `computed_is_send`, other reads neither. Both
 * are '1' when the row's sender is the account owner.
 */
export type SendFlags = 'both' | 'computed' | 'none'

export const messageTableName = (username: string): string =>
  `Msg_${createHash('md5').update(username).digest('hex')}`

/**
 * Locates per-chat message tables across shards and resolves sender ids.
 *
 * A chat's messages live in one `Msg_<md5(username)>` table per shard that
 * holds any of them; `real_sender_id` is the rowid of the sender in that
 * shard's `Name2Id` table (docs/engine/specs/storage-format.md). Both lookups
 * are cached per account and dropped when the account closes.
 */
export class MessageTables {
  private tablesByShard = new Map<string, { version: bigint; names: Set<string> }>()
  private name2id = new Map<string, Map<bigint, string>>()

  constructor(private readonly ctx: EngineContext) {
    ctx.onClose(() => this.reset())
  }

  reset(): void {
    this.tablesByShard.clear()
    this.name2id.clear()
  }

  shards(): string[] {
    return this.ctx.account().layout.messageDbs()
  }

  /** Message table names of one shard; re-read when WeChat changes the shard's schema. */
  private tableSet(dbPath: string): Set<string> {
    const db = this.ctx.reader(dbPath)
    const version = BigInt(db.pragma('schema_version', { simple: true }) as bigint | number)
    const cached = this.tablesByShard.get(dbPath)
    if (cached && cached.version === version) return cached.names
    const names = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 4) = 'Msg_'`)
      .pluck()
      .all() as string[]
    const entry = { version, names: new Set(names) }
    this.tablesByShard.set(dbPath, entry)
    return entry.names
  }

  /** Every message table of one shard; empty for a missing file. */
  tablesIn(dbPath: string): string[] {
    return existsSync(dbPath) ? [...this.tableSet(dbPath)] : []
  }

  /** Tables that hold messages of `username`, in shard file-name order. */
  tablesFor(username: string): MessageTable[] {
    const tableName = messageTableName(String(username || ''))
    const found: MessageTable[] = []
    for (const dbPath of this.shards()) {
      if (!existsSync(dbPath)) continue
      if (this.tableSet(dbPath).has(tableName)) found.push({ dbPath, tableName })
    }
    return found
  }

  /** `real_sender_id` of the account owner in one shard, or null when the owner is not listed. */
  ownerSenderId(dbPath: string): bigint | null {
    const owner = this.ctx.account().wxid
    if (!owner) return null
    const id = this.ctx.reader(dbPath).prepare('SELECT rowid FROM Name2Id WHERE user_name = ?').pluck().get(owner)
    return typeof id === 'bigint' ? id : typeof id === 'number' ? BigInt(id) : null
  }

  /** Username for a `real_sender_id` of one shard, or '' when unknown. */
  senderName(dbPath: string, senderId: bigint | number | string | null | undefined): string {
    if (senderId === null || senderId === undefined || senderId === '') return ''
    let id: bigint
    try {
      id = BigInt(senderId)
    } catch {
      return ''
    }
    let map = this.name2id.get(dbPath)
    // WeChat appends new senders while it runs: reload once on an unknown id.
    if (!map || !map.has(id)) {
      map = this.loadName2Id(dbPath)
      this.name2id.set(dbPath, map)
    }
    return map.get(id) ?? ''
  }

  private loadName2Id(dbPath: string): Map<bigint, string> {
    const map = new Map<bigint, string>()
    const rows = this.ctx.reader(dbPath).prepare('SELECT rowid AS id, user_name AS name FROM Name2Id').all() as Array<{ id: bigint; name: string | null }>
    for (const row of rows) map.set(BigInt(row.id), String(row.name ?? ''))
    return map
  }

  /**
   * Reads rows of one message table in the legacy encoding and adds the
   * derived fields `_db_path`, `table_name` and `sender_username`. `whereSql`
   * and `orderSql` are complete clauses (may be empty); values go in `params`.
   * Returns each row's ordering key alongside.
   */
  readRows(
    table: MessageTable, whereSql: string, params: unknown[], orderSql: string, limit: number, offset = 0, sendFlags: SendFlags = 'none',
  ): { rows: LegacyRow[]; keys: MessageKey[] } {
    const owner = sendFlags === 'none' ? '' : this.ctx.account().wxid
    const sql = `SELECT *, create_time AS __t, sort_seq AS __s, local_id AS __l FROM "${table.tableName}" ${whereSql} ${orderSql} LIMIT ? OFFSET ?`
    const statement = this.ctx.reader(table.dbPath).prepare(sql)
    const columns = statement.columns().map((column) => column.name)
    const senderIndex = columns.indexOf('real_sender_id')
    const values = statement.raw(true).all(...params, limit, offset) as SqlValue[][]
    const rows: LegacyRow[] = []
    const keys: MessageKey[] = []
    const visible = columns.length - 3
    for (const value of values) {
      const row: LegacyRow = encodeLegacyRow(columns.slice(0, visible), value.slice(0, visible))
      row._db_path = table.dbPath
      row.table_name = table.tableName
      row.sender_username = this.senderName(table.dbPath, senderIndex >= 0 ? (value[senderIndex] as bigint | null) : null)
      if (sendFlags !== 'none') {
        const sent = owner !== '' && row.sender_username === owner ? '1' : '0'
        row.computed_is_send = sent
        if (sendFlags === 'both') row.is_send = sent
      }
      rows.push(sortKeys(row))
      keys.push([asBig(value[visible]), asBig(value[visible + 1]), asBig(value[visible + 2])])
    }
    return { rows, keys }
  }
}

export function asBig(value: SqlValue | undefined): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number') return BigInt(Math.trunc(value))
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value)
  return 0n
}

export function compareKeys(a: MessageKey, b: MessageKey): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return 0
}

export function sortKeys<T extends Record<string, unknown>>(record: T): T {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) out[key] = record[key]
  return out as T
}
