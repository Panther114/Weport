import { resolve } from 'node:path'
import type { Connection } from '../db/cipher'
import type { EngineContext } from '../core/EngineCore'
import { wcdbReadOnlyGuard } from '../../services/export/readOnlyGuard'
import type { MessageTable, MessageTables } from './messageTables'
import {
  CACHE_TABLE, CACHED_COLUMNS, SNS_TRIGGER, SNS_TRIGGER_SQL,
  cacheIndexSql, cacheTableSql, captureTriggerName, captureTriggerSql,
  restoreTriggerName, restoreTriggerSql, sameSql,
} from '../write/antiRecall'

type Result = { success: boolean; error?: string }
type Row<T> = { sessionId: string } & T

const MESSAGE_NOT_FOUND = '未找到消息'
const SNS_POST_NOT_FOUND = '记录不存在'
const NO_MESSAGE_TABLE = '无法确认防撤回消息表'

/**
 * Write operations on the user's WeChat databases (docs/engine/specs/writes.md):
 * anti-recall and Moments delete protection, message edit and delete, and
 * marking sessions read. Each operation runs in one IMMEDIATE transaction per
 * database on a writer connection that is closed afterwards, and is recorded
 * by the read-only guard's audit trail.
 */
export class WritesDomain {
  constructor(private readonly ctx: EngineContext, private readonly tables: MessageTables) {}

  // ------------------------------------------------------------ plumbing

  private write<T extends Result>(operation: string, run: () => T): Promise<T | { success: false; error: string }> {
    return this.ctx.guard(() => {
      this.ctx.account()
      return wcdbReadOnlyGuard.runWrite(`engine-${operation}`, operation, async () => run())
    })
  }

  /** Runs `work` in an IMMEDIATE transaction on `file`, then closes the writer. */
  private inTransaction<T>(file: string, work: (db: Connection) => T): T {
    const db = this.ctx.writer(file)
    try {
      return db.transaction(() => work(db)).immediate()
    } finally {
      this.ctx.releaseWriter(file)
    }
  }

  private static uniqueIds(sessionIds: unknown): string[] {
    if (!Array.isArray(sessionIds)) return []
    return [...new Set(sessionIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
  }

  private static batch<T extends Result>(rows: Array<Row<T>>): { success: boolean; rows: Array<Row<T>>; error?: string } {
    const failed = rows.filter((row) => !row.success)
    if (failed.length === 0) return { success: true, rows }
    return { success: false, rows, error: failed.find((row) => row.error)?.error || `${failed.length} 个会话处理失败` }
  }

  private static triggerSql(db: Connection, name: string): string | null {
    const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?`).pluck().get(name)
    return typeof sql === 'string' ? sql : null
  }

  private static columnsOf(db: Connection, table: string): Set<string> {
    return new Set((db.prepare(`SELECT name FROM pragma_table_info(?)`).pluck().all(table) as string[]))
  }

  // ------------------------------------------------------------ anti-recall

  private protectedColumns(db: Connection, table: string): string[] {
    const inTable = WritesDomain.columnsOf(db, table)
    const inCache = WritesDomain.columnsOf(db, CACHE_TABLE)
    return CACHED_COLUMNS.filter((name) => inTable.has(name) && inCache.has(name))
  }

  private tableInstalled(db: Connection, table: string): boolean {
    return WritesDomain.triggerSql(db, captureTriggerName(table)) !== null
      && WritesDomain.triggerSql(db, restoreTriggerName(table)) !== null
  }

  /** Installs or upgrades the two triggers of one table; returns whether both existed before. */
  private protectTable(db: Connection, table: string): boolean {
    db.exec(cacheTableSql())
    db.exec(cacheIndexSql())
    const columns = this.protectedColumns(db, table)
    const wanted = [
      [captureTriggerName(table), captureTriggerSql(table, columns)],
      [restoreTriggerName(table), restoreTriggerSql(table, columns)],
    ] as const
    let existed = true
    for (const [name, sql] of wanted) {
      const current = WritesDomain.triggerSql(db, name)
      if (current === null) existed = false
      if (sameSql(current, sql)) continue
      if (current !== null) db.exec(`DROP TRIGGER "${name}"`)
      db.exec(sql)
    }
    return existed
  }

  private static unprotectTable(db: Connection, table: string): void {
    db.exec(`DROP TRIGGER IF EXISTS "${captureTriggerName(table)}"`)
    db.exec(`DROP TRIGGER IF EXISTS "${restoreTriggerName(table)}"`)
  }

  async checkMessageAntiRevokeTriggers(sessionIds: string[]) {
    return this.ctx.guard(() => {
      const rows = WritesDomain.uniqueIds(sessionIds).map((sessionId) => {
        const tables = this.tables.tablesFor(sessionId)
        const installed = tables.length > 0
          && tables.every((table) => this.tableInstalled(this.ctx.reader(table.dbPath), table.tableName))
        return { sessionId, success: true, installed }
      })
      return WritesDomain.batch(rows)
    })
  }

  async installMessageAntiRevokeTriggers(sessionIds: string[]) {
    return this.write('installMessageAntiRevokeTriggers', () => {
      const rows = WritesDomain.uniqueIds(sessionIds).map((sessionId): Row<Result & { alreadyInstalled?: boolean }> => {
        try {
          const tables = this.tables.tablesFor(sessionId)
          if (tables.length === 0) return { sessionId, success: false, error: NO_MESSAGE_TABLE }
          let alreadyInstalled = true
          for (const table of tables) {
            const existed = this.inTransaction(table.dbPath, (db) => this.protectTable(db, table.tableName))
            alreadyInstalled &&= existed
          }
          return { sessionId, success: true, alreadyInstalled }
        } catch (error) {
          return { sessionId, success: false, error: String((error as Error)?.message ?? error) }
        }
      })
      return WritesDomain.batch(rows)
    })
  }

  async uninstallMessageAntiRevokeTriggers(sessionIds: string[]) {
    return this.write('uninstallMessageAntiRevokeTriggers', () => {
      const rows = WritesDomain.uniqueIds(sessionIds).map((sessionId): Row<Result> => {
        try {
          for (const table of this.tables.tablesFor(sessionId)) {
            this.inTransaction(table.dbPath, (db) => WritesDomain.unprotectTable(db, table.tableName))
          }
          return { sessionId, success: true }
        } catch (error) {
          return { sessionId, success: false, error: String((error as Error)?.message ?? error) }
        }
      })
      return WritesDomain.batch(rows)
    })
  }

  // ------------------------------------------------------------ Moments protection

  private snsDb(): string {
    return this.ctx.account().layout.snsDb
  }

  async checkSnsBlockDeleteTrigger() {
    return this.ctx.guard(() => ({
      success: true,
      installed: WritesDomain.triggerSql(this.ctx.reader(this.snsDb()), SNS_TRIGGER) !== null,
    }))
  }

  async installSnsBlockDeleteTrigger() {
    return this.write('installSnsBlockDeleteTrigger', () => this.inTransaction(this.snsDb(), (db) => {
      const alreadyInstalled = WritesDomain.triggerSql(db, SNS_TRIGGER) !== null
      if (!alreadyInstalled) db.exec(SNS_TRIGGER_SQL)
      return { success: true, alreadyInstalled }
    }))
  }

  async uninstallSnsBlockDeleteTrigger() {
    return this.write('uninstallSnsBlockDeleteTrigger', () => this.inTransaction(this.snsDb(), (db) => {
      db.exec(`DROP TRIGGER IF EXISTS ${SNS_TRIGGER}`)
      return { success: true }
    }))
  }

  /**
   * Deletes one Moments post. The delete protection blocks WeChat's deletions,
   * not the user's own: an installed protection trigger is lifted for this one
   * statement and restored with its stored definition in the same transaction.
   */
  async deleteSnsPost(postId: string) {
    return this.write('deleteSnsPost', (): Result => {
      const text = String(postId ?? '').trim()
      if (!/^\d+$/.test(text)) return { success: false, error: SNS_POST_NOT_FOUND }
      const tid = BigInt.asIntN(64, BigInt(text))
      return this.inTransaction(this.snsDb(), (db) => {
        const protection = WritesDomain.triggerSql(db, SNS_TRIGGER)
        if (protection !== null) db.exec(`DROP TRIGGER ${SNS_TRIGGER}`)
        const removed = db.prepare('DELETE FROM SnsTimeLine WHERE tid = ?').run(tid).changes
        if (protection !== null) db.exec(protection)
        return removed > 0 ? { success: true } : { success: false, error: SNS_POST_NOT_FOUND }
      })
    })
  }

  // ------------------------------------------------------------ messages

  private candidateTables(sessionId: string, dbPathHint?: string): MessageTable[] {
    const tables = this.tables.tablesFor(sessionId)
    const hint = String(dbPathHint ?? '').trim()
    if (!hint) return tables
    const wanted = resolve(hint).toLowerCase()
    const hinted = tables.filter((table) => resolve(table.dbPath).toLowerCase() === wanted)
    return hinted.length > 0 ? hinted : tables
  }

  /**
   * Replaces a message's text. The row is matched on `local_id` and, when
   * `createTime` is non-zero, `create_time`. The new text is stored plain:
   * `compress_content` is cleared and a zstd marker (`WCDB_CT_message_content
   * = 4`) is reset to 0 so WeChat and Weport do not try to decompress it.
   */
  async updateMessage(sessionId: string, localId: number, createTime: number, newContent: string) {
    return this.write('updateMessage', (): Result => {
      const time = Number(createTime) || 0
      for (const table of this.candidateTables(sessionId)) {
        const changed = this.inTransaction(table.dbPath, (db) => {
          const columns = WritesDomain.columnsOf(db, table.tableName)
          const assignments = ['message_content = @content']
          if (columns.has('compress_content')) assignments.push('compress_content = NULL')
          if (columns.has('WCDB_CT_message_content')) {
            assignments.push('WCDB_CT_message_content = CASE WHEN WCDB_CT_message_content = 4 THEN 0 ELSE WCDB_CT_message_content END')
          }
          return db.prepare(
            `UPDATE "${table.tableName}" SET ${assignments.join(', ')} WHERE local_id = @localId AND (@time = 0 OR create_time = @time)`,
          ).run({ content: String(newContent ?? ''), localId: BigInt(Math.trunc(Number(localId) || 0)), time: BigInt(time) }).changes
        })
        if (changed > 0) return { success: true }
      }
      return { success: false, error: MESSAGE_NOT_FOUND }
    })
  }

  /** Deletes one message, matched like `updateMessage`; `dbPathHint` narrows the shard. */
  async deleteMessage(sessionId: string, localId: number, createTime: number, dbPathHint?: string) {
    return this.write('deleteMessage', (): Result => {
      const time = BigInt(Number(createTime) || 0)
      const id = BigInt(Math.trunc(Number(localId) || 0))
      for (const table of this.candidateTables(sessionId, dbPathHint)) {
        const removed = this.inTransaction(table.dbPath, (db) => db.prepare(
          `DELETE FROM "${table.tableName}" WHERE local_id = ? AND (? = 0 OR create_time = ?)`,
        ).run(id, time, time).changes)
        if (removed > 0) return { success: true }
      }
      return { success: false, error: MESSAGE_NOT_FOUND }
    })
  }

  // ------------------------------------------------------------ sessions

  async markAllSessionsRead() {
    return this.write('markAllSessionsRead', (): Result => this.inTransaction(this.ctx.account().layout.sessionDb, (db) => {
      db.prepare('UPDATE SessionTable SET unread_count = 0 WHERE unread_count <> 0').run()
      return { success: true }
    }))
  }
}
