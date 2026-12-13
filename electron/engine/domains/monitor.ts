import type { EngineContext } from '../core/EngineCore'
import type { SqlValue } from '../core/legacyValues'
import { ChangeWatcher, type FileChange } from '../watch/changeWatcher'
import type { MessageTables } from './messageTables'

const MESSAGE_SHARD = /^(biz_)?message_\d+\.db$/

/** The event body: the legacy `{ action, db, table }` fields plus the advanced message tables. */
export interface MonitorEvent {
  action: 'update'
  db: string
  table: string
  tables?: string[]
}

/**
 * Database change notifications (docs/engine/specs/monitor.md).
 *
 * `setMonitor` starts a ChangeWatcher on the open account. Each settled WAL
 * change becomes a `monitor` event `{ type: 'update', json }`, where `json`
 * carries the fields of the legacy notification (`action`, `db`, `table`).
 * For a message shard, `tables` additionally lists the `Msg_` tables whose
 * newest `sort_seq` advanced, so listeners can refresh only those chats; the
 * legacy notification named the file only.
 */
export class MonitorDomain {
  private watcher: ChangeWatcher | null = null
  /** Newest sort_seq per shard and table, taken when the shard was last examined. */
  private newest = new Map<string, Map<string, bigint>>()

  constructor(private readonly ctx: EngineContext, private readonly tables: MessageTables) {
    ctx.onClose(() => this.stopMonitor())
  }

  setMonitor(): { success: boolean } {
    this.stopMonitor()
    let storageDir: string
    try {
      storageDir = this.ctx.account().layout.storageDir
    } catch {
      return { success: false }
    }
    for (const shard of this.tables.shards()) this.advanced(shard)
    this.watcher = new ChangeWatcher(storageDir, (change) => this.report(change))
    return { success: this.watcher.start() }
  }

  stopMonitor(): { success: true } {
    this.watcher?.stop()
    this.watcher = null
    this.newest.clear()
    return { success: true }
  }

  private report(change: FileChange): void {
    if (!this.watcher) return
    const event: MonitorEvent = { action: 'update', db: change.file, table: tableKind(change) }
    if (change.folder === 'message' && MESSAGE_SHARD.test(change.file)) {
      try {
        const dbPath = this.ctx.account().layout.path('message', change.file)
        event.tables = this.advanced(dbPath)
      } catch (error) {
        this.ctx.log(`monitor: ${change.file}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.ctx.emit('monitor', { type: event.action, json: JSON.stringify(event) })
  }

  /**
   * Message tables of a shard whose newest sort_seq is above the remembered
   * value, and remembers the new values. A table seen for the first time counts
   * as advanced once the shard has been examined before. Each probe is one
   * descent of the table's sort_seq index.
   */
  private advanced(dbPath: string): string[] {
    const db = this.ctx.reader(dbPath)
    const known = this.newest.get(dbPath)
    const next = new Map<string, bigint>()
    const changed: string[] = []
    for (const table of this.tables.tablesIn(dbPath).sort()) {
      const row = db.prepare(`SELECT max(sort_seq) FROM "${table}"`).raw(true).safeIntegers(true).get() as SqlValue[] | undefined
      const value = typeof row?.[0] === 'bigint' ? row[0] : 0n
      next.set(table, value)
      if (known && value > (known.get(table) ?? -1n)) changed.push(table)
    }
    this.newest.set(dbPath, next)
    return changed
  }
}

/** The legacy `table` value: the database kind a file belongs to. */
function tableKind(change: FileChange): string {
  if (change.folder === 'message') return MESSAGE_SHARD.test(change.file) ? 'message' : change.file.replace(/\.db$/, '')
  return change.folder
}
