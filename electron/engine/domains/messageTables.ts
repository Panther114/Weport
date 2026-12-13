import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { EngineContext } from '../core/EngineCore'

/** One per-chat message table inside one message shard. */
export interface MessageTable {
  dbPath: string
  tableName: string
}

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
}
