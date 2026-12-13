import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync } from 'node:fs'
import { dirname, relative, resolve, isAbsolute } from 'node:path'
import type { Statement } from 'better-sqlite3-multiple-ciphers'
import type { EngineContext } from '../core/EngineCore'
import { type Connection, openEncrypted } from '../db/cipher'
import { wcdbReadOnlyGuard } from '../../services/export/readOnlyGuard'
import {
  type Cell, MalformedCell, SNAPSHOT_MAGIC, SnapshotWriter, decodeCell, encodeCell, readLines,
} from '../write/snapshotFormat'

type ExportResult = { success: boolean; rows?: number; columns?: number; error?: string }
type ImportResult = {
  success: boolean; rows?: number; inserted?: number; ignored?: number; malformed?: number; columns?: number; error?: string
}

/** Error codes of the 1.x engine, kept because backup code and logs use them. */
const TABLE_NOT_FOUND = 'table_not_found'
const INVALID_SNAPSHOT = 'invalid_snapshot'
const OPEN_INPUT_FAILED = 'open_input_failed'
const OPEN_OUTPUT_FAILED = 'open_output_failed'
const CREATE_TABLE_FAILED = 'create_table_failed'
const INVALID_SCHEMA = 'missing_or_invalid_schema'
const NO_MATCHING_COLUMNS = 'no_matching_columns'
const NO_DATABASE = 'db_not_found'

/** Database kinds that backups use; other kinds are refused like in 1.x. */
const SNAPSHOT_KINDS = new Set(['session', 'contact', 'emoticon', 'message', 'media', 'sns', 'hardlink'])

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`

/**
 * Table snapshot export and import for backup and restore
 * (docs/engine/specs/snapshots.md, file format in write/snapshotFormat.ts).
 */
export class SnapshotsDomain {
  constructor(private readonly ctx: EngineContext) {}

  private database(kind: string, dbPath: string): string | null {
    if (!SNAPSHOT_KINDS.has(String(kind || '').toLowerCase())) return null
    const file = this.ctx.resolveDb(kind, dbPath)
    return file && existsSync(file) ? file : null
  }

  /**
   * Target of a restore. A database that does not exist yet (a restore onto a
   * fresh WeChat installation) is created, encrypted with the account key,
   * when it lies inside the account directory. Scan-mode accounts have no
   * account key and cannot create databases.
   */
  private restoreTarget(kind: string, dbPath: string): string | null {
    const existing = this.database(kind, dbPath)
    if (existing) return existing
    if (!SNAPSHOT_KINDS.has(String(kind || '').toLowerCase())) return null
    const file = this.ctx.resolveDb(kind, dbPath)
    const account = this.ctx.account()
    if (!file || !account.passphrase) return null
    const inside = relative(resolve(account.layout.accountDir), resolve(file))
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) return null
    mkdirSync(dirname(file), { recursive: true })
    openEncrypted(file, { kind: 'passphrase', hex: account.passphrase }, { readonly: false, create: true }).close()
    return file
  }

  private static tableExists(db: Connection, table: string): boolean {
    return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).pluck().get(table) !== undefined
  }

  async exportTableSnapshot(kind: string, dbPath: string, tableName: string, outputPath: string): Promise<ExportResult> {
    return this.ctx.guard((): ExportResult => {
      const file = this.database(kind, dbPath)
      if (!file) return { success: false, error: NO_DATABASE }
      const db = this.ctx.reader(file)
      const table = String(tableName || '')
      if (!SnapshotsDomain.tableExists(db, table)) return { success: false, error: TABLE_NOT_FOUND }

      const columns = (db.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).pluck().all(table) as string[])
      // Each column is read twice: its value, and for TEXT its exact bytes, so
      // text that is not valid UTF-8 is copied unchanged.
      const select = columns.map((name) => `${quote(name)}, CASE WHEN typeof(${quote(name)}) = 'text' THEN CAST(${quote(name)} AS BLOB) END`)
      const statement = db.prepare(`SELECT ${select.join(', ')} FROM ${quote(table)}`).raw(true)

      const target = String(outputPath || '')
      const partial = `${target}.partial`
      let fd: number
      try {
        mkdirSync(dirname(resolve(target)), { recursive: true })
        fd = openSync(partial, 'w')
      } catch {
        return { success: false, error: OPEN_OUTPUT_FAILED }
      }
      let rows = 0
      try {
        const writer = new SnapshotWriter(fd)
        writer.write(SnapshotWriter.header(columns))
        for (const raw of statement.iterate() as Iterable<Cell[]>) {
          const cells: string[] = []
          for (let index = 0; index < columns.length; index += 1) {
            const textBytes = raw[index * 2 + 1]
            cells.push(textBytes !== null && textBytes !== undefined ? encodeCell(textBytes, true) : encodeCell(raw[index * 2]))
          }
          writer.write(`${cells.join('\t')}\n`)
          rows += 1
        }
        writer.flush()
      } catch (error) {
        closeSync(fd)
        rmSync(partial, { force: true })
        throw error
      }
      closeSync(fd)
      renameSync(partial, target)
      return { success: true, rows, columns: columns.length }
    })
  }

  async importTableSnapshot(kind: string, dbPath: string, tableName: string, inputPath: string): Promise<ImportResult> {
    return this.importSnapshot(kind, dbPath, tableName, inputPath, null)
  }

  async importTableSnapshotWithSchema(kind: string, dbPath: string, tableName: string, inputPath: string, createTableSql: string): Promise<ImportResult> {
    if (!String(createTableSql || '').trim()) return { success: false, error: INVALID_SCHEMA }
    return this.importSnapshot(kind, dbPath, tableName, inputPath, String(createTableSql))
  }

  /**
   * Inserts the rows of a snapshot with `INSERT OR IGNORE`, in one transaction:
   * either every readable row is written or none is. Rows with fewer cells than
   * the header or with an unreadable number are counted as malformed and
   * skipped; file columns the table lacks are ignored.
   */
  private importSnapshot(kind: string, dbPath: string, tableName: string, inputPath: string, createTableSql: string | null): Promise<ImportResult> {
    return this.ctx.guard(() => wcdbReadOnlyGuard.runWrite('engine-importTableSnapshot', 'importTableSnapshot', async (): Promise<ImportResult> => {
      const input = String(inputPath || '')
      if (!existsSync(input)) return { success: false, error: OPEN_INPUT_FAILED }
      const lines = readLines(input)
      let header: { columns: string[] }
      try {
        header = SnapshotsDomain.readHeader(lines)
      } catch {
        lines.return(undefined)
        return { success: false, error: INVALID_SNAPSHOT }
      }
      const file = createTableSql !== null ? this.restoreTarget(kind, dbPath) : this.database(kind, dbPath)
      if (!file) {
        lines.return(undefined)
        return { success: false, error: NO_DATABASE }
      }

      const table = String(tableName || '')
      const db = this.ctx.writer(file)
      try {
        return db.transaction((): ImportResult => {
          if (createTableSql !== null) SnapshotsDomain.createTable(db, table, createTableSql)
          if (!SnapshotsDomain.tableExists(db, table)) return { success: false, error: TABLE_NOT_FOUND }
          return SnapshotsDomain.insertRows(db, table, header.columns, lines)
        }).immediate()
      } finally {
        lines.return(undefined)
        this.ctx.releaseWriter(file)
      }
    }))
  }

  private static readHeader(lines: Generator<string>): { columns: string[] } {
    const magic = lines.next()
    if (magic.done || magic.value !== SNAPSHOT_MAGIC) throw new Error(INVALID_SNAPSHOT)
    const names = lines.next()
    if (names.done) throw new Error(INVALID_SNAPSHOT)
    const columns = JSON.parse(names.value) as unknown
    if (!Array.isArray(columns) || !columns.every((name) => typeof name === 'string')) throw new Error(INVALID_SNAPSHOT)
    return { columns }
  }

  /** Runs a backup's CREATE TABLE statement after checking it is exactly that one statement. */
  private static createTable(db: Connection, table: string, sql: string): void {
    if (!/^\s*CREATE\s+TABLE\b/i.test(sql)) throw new Error(INVALID_SCHEMA)
    let statement: Statement
    try {
      statement = db.prepare(sql)
    } catch (error) {
      const message = String((error as Error)?.message)
      if (/more than one statement/i.test(message)) throw new Error(INVALID_SCHEMA)
      if (SnapshotsDomain.tableExists(db, table) && /already exists/i.test(message)) return
      throw new Error(CREATE_TABLE_FAILED)
    }
    try {
      statement.run()
    } catch {
      throw new Error(CREATE_TABLE_FAILED)
    }
  }

  private static insertRows(db: Connection, table: string, fileColumns: string[], lines: Generator<string>): ImportResult {
    const tableColumns = new Set(db.prepare(`SELECT name FROM pragma_table_info(?)`).pluck().all(table) as string[])
    const used = fileColumns.map((name, index) => ({ name, index })).filter((column) => tableColumns.has(column.name))
    if (used.length === 0) return { success: false, error: NO_MATCHING_COLUMNS }
    const statements = new Map<string, Statement>()
    const statementFor = (rawText: boolean[]): Statement => {
      const key = rawText.map((flag) => (flag ? '1' : '0')).join('')
      let statement = statements.get(key)
      if (!statement) {
        const values = rawText.map((flag) => (flag ? 'CAST(? AS TEXT)' : '?'))
        statement = db.prepare(`INSERT OR IGNORE INTO ${quote(table)} (${used.map((column) => quote(column.name)).join(', ')}) VALUES (${values.join(', ')})`)
        statements.set(key, statement)
      }
      return statement
    }

    let rows = 0
    let inserted = 0
    let malformed = 0
    for (const line of lines) {
      if (line.length === 0) continue
      rows += 1
      const cells = line.split('\t')
      if (cells.length < fileColumns.length) {
        malformed += 1
        continue
      }
      const values: Cell[] = []
      const rawText: boolean[] = []
      try {
        for (const column of used) {
          const cell = decodeCell(cells[column.index])
          values.push(cell.value)
          rawText.push(cell.rawText)
        }
      } catch (error) {
        if (!(error instanceof MalformedCell)) throw error
        malformed += 1
        continue
      }
      inserted += statementFor(rawText).run(...values).changes
    }
    return { success: true, rows, inserted, ignored: rows - malformed - inserted, malformed, columns: used.length }
  }
}
