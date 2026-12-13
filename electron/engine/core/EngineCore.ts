import { existsSync, openSync, readSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { AccountLayout } from '../db/account'
import { assertKey, type Connection, type DbKey } from '../db/cipher'
import { ConnectionPool } from '../db/pool'
import { encodeLegacyRow, type SqlValue } from './legacyValues'
import { wcdbReadOnlyGuard } from '../../services/export/readOnlyGuard'

export const NOT_CONNECTED = '数据库未连接'

export type Result<T extends object = object> = ({ success: true } & T) | { success: false; error: string }

/** A derived per-database key from scan mode: `id` is the path below db_storage. */
export interface ScannedKey {
  id: string
  keyHex: string
}

interface OpenAccount {
  layout: AccountLayout
  wxid: string
  /** Passphrase hex for passphrase accounts; null for scan-mode accounts. */
  passphrase: string | null
  pool: ConnectionPool
}

const fail = (error: unknown): { success: false; error: string } => ({
  success: false,
  error: error instanceof Error ? error.message : String(error),
})

/**
 * The v2 data engine. One instance serves one open account. Every public
 * method keeps the request and result shape of the legacy host protocol
 * (docs/engine/specs/host-protocol.md) so the facade in wcdbService is
 * unchanged; the implementation reads WeChat's databases directly through
 * SQLite3 Multiple Ciphers.
 */
/**
 * What a domain module (sessions, contacts, statistics, ...) may use. Domain
 * modules are separate classes registered with `EngineCore.register`, so each
 * area can be developed and tested without touching the others.
 */
export interface EngineContext {
  /** The open account; throws NotConnectedError when none is open. */
  account(): OpenAccount
  /** Read-only connection to a database of the open account. */
  reader(file: string): Connection
  /** Writable connection, for the explicit write operations only. */
  writer(file: string): Connection
  releaseWriter(file: string): void
  /** Database named by an explicit path, else the default database of a query kind, else null. */
  resolveDb(kind: string, path: string | null | undefined): string | null
  /** Read query with rows in the legacy string encoding. */
  legacyRows(file: string, sql: string, params?: unknown[]): Record<string, string>[]
  /** Wraps a request: maps NotConnectedError and exceptions to `{ success: false, error }`. */
  guard<T extends { success: boolean }>(run: () => T | Promise<T>): Promise<T | { success: false; error: string }>
  log(line: string): void
  /** Called whenever the account is closed or replaced; clear account-scoped caches here. */
  onClose(listener: () => void): void
  /** Sends an unsolicited event (for example `monitor`) to the host's client; dropped when no sink is set. */
  emit(type: string, payload: unknown): void
}

/** Receives engine events; the host forwards them as `{ id: -1, type, payload }`. */
export type EventSink = (type: string, payload: unknown) => void

export type { OpenAccount }

export class EngineCore {
  protected account: OpenAccount | null = null
  private readonly domains: object[] = []
  private readonly closeListeners: Array<() => void> = []
  readonly context: EngineContext = {
    account: () => this.requireAccount(),
    reader: (file) => this.reader(file),
    writer: (file) => this.writer(file),
    releaseWriter: (file) => this.requireAccount().pool.releaseWriter(file),
    resolveDb: (kind, path) => this.resolveKindPath(kind, path),
    legacyRows: (file, sql, params) => this.legacyRows(file, sql, params),
    guard: (run) => this.guard(run),
    log: (line) => this.log(line),
    onClose: (listener) => { this.closeListeners.push(listener) },
    emit: (type, payload) => { this.eventSink?.(type, payload) },
  }
  private eventSink: EventSink | null = null

  /** Installs the receiver of engine events (set by the host process, not a host request). */
  setEventSink(sink: EventSink | null): void {
    this.eventSink = sink
  }

  /** Adds a domain module; its public methods become host request handlers. */
  register(domain: object): this {
    this.domains.push(domain)
    return this
  }

  /** Finds the implementation of a host method on the core or a registered domain. */
  resolve(method: string): ((...args: unknown[]) => unknown) | null {
    for (const target of [this, ...this.domains] as Array<Record<string, unknown>>) {
      const fn = target[method]
      if (typeof fn === 'function' && method !== 'constructor') return (fn as (...a: unknown[]) => unknown).bind(target)
    }
    return null
  }
  private lastInitError: string | null = null
  private logEnabled = false
  private readonly logs: string[] = []
  protected userDataPath = ''

  // ---------------------------------------------------------------- lifecycle

  setPaths(_resourcesPath: string, userDataPath: string): void {
    this.userDataPath = userDataPath
  }

  setLogEnabled(enabled: boolean): void {
    this.logEnabled = Boolean(enabled)
  }

  protected log(line: string): void {
    if (!this.logEnabled) return
    this.logs.push(`${new Date().toISOString()} ${line}`)
    if (this.logs.length > 500) this.logs.splice(0, this.logs.length - 500)
  }

  getLogs(): { success: true; logs: string[] } {
    return { success: true, logs: [...this.logs] }
  }

  getLastInitError(): string | null {
    return this.lastInitError
  }

  isConnected(): boolean {
    return this.account !== null
  }

  /** Opens `accountDir` with a passphrase key and returns the new account, or throws. */
  private openWith(accountDir: string, keyFor: (file: string) => DbKey | null, passphrase: string | null): OpenAccount {
    const layout = new AccountLayout(accountDir)
    if (!layout.exists()) throw new Error('账号目录中没有 db_storage')
    if (!existsSync(layout.sessionDb)) throw new Error('账号目录中没有 session.db')
    const pool = new ConnectionPool(keyFor)
    try {
      // Opening session.db verifies the key before the account is accepted.
      pool.reader(layout.sessionDb)
    } catch (error) {
      pool.closeAll()
      throw new Error(`密钥无法解密 session.db：${error instanceof Error ? error.message : String(error)}`)
    }
    return { layout, wxid: AccountLayout.wxidOf(accountDir), passphrase, pool }
  }

  async testConnection(accountDir: string, hexKey: string): Promise<{ success: boolean; error?: string; sessionCount?: number }> {
    if (this.account && this.account.layout.accountDir === accountDir && this.account.passphrase === hexKey) {
      return { success: true, sessionCount: 0 }
    }
    try {
      const key: DbKey = { kind: 'passphrase', hex: String(hexKey || '').trim() }
      assertKey(key)
      const probe = this.openWith(accountDir, () => key, key.hex)
      probe.pool.closeAll()
      return { success: true, sessionCount: 0 }
    } catch (error) {
      return fail(error)
    }
  }

  async open(accountDir: string, hexKey: string): Promise<boolean> {
    this.lastInitError = null
    const hex = String(hexKey || '').trim()
    if (this.account && this.account.layout.accountDir === accountDir && this.account.passphrase === hex) return true
    await this.close()
    try {
      const key: DbKey = { kind: 'passphrase', hex }
      assertKey(key)
      this.account = this.openWith(accountDir, () => key, hex)
      this.log(`open ok`)
      return true
    } catch (error) {
      this.lastInitError = error instanceof Error ? error.message : String(error)
      this.log(`open failed: ${this.lastInitError}`)
      return false
    }
  }

  /**
   * Opens a scan-mode account: every database has its own derived key. Unlike
   * the legacy engine no re-encrypted mirror is written; each file is opened
   * with its key and the salt read from its first page.
   */
  async openScanned(accountDir: string, keys: ScannedKey[]): Promise<{ success: boolean; sourceFingerprint?: string; error?: string }> {
    this.lastInitError = null
    await this.close()
    const byId = new Map<string, string>()
    for (const entry of keys || []) {
      const id = String(entry?.id || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
      const hex = String(entry?.keyHex || '').trim().toLowerCase()
      if (id && /^[0-9a-f]{64}$/.test(hex)) byId.set(id, hex)
    }
    const layout = new AccountLayout(accountDir)
    const keyFor = (file: string): DbKey | null => {
      const relative = file.slice(layout.storageDir.length).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
      const hex = byId.get(relative)
      if (!hex) return null
      const salt = readSalt(file)
      return salt ? { kind: 'raw', hex: hex + salt } : null
    }
    try {
      this.account = this.openWith(accountDir, keyFor, null)
      return { success: true, sourceFingerprint: '' }
    } catch (error) {
      this.lastInitError = error instanceof Error ? error.message : String(error)
      return fail(error)
    }
  }

  async close(): Promise<void> {
    const account = this.account
    this.account = null
    account?.pool.closeAll()
    this.onClosed()
  }

  private onClosed(): void {
    for (const listener of this.closeListeners) {
      try { listener() } catch { /* a cache reset must not block closing */ }
    }
  }

  async shutdown(): Promise<void> {
    await this.close()
  }

  // ---------------------------------------------------------------- helpers

  protected requireAccount(): OpenAccount {
    if (!this.account) throw new NotConnectedError()
    return this.account
  }

  /** Read connection for a database of the open account. Paths outside the account are refused. */
  protected reader(file: string): Connection {
    const account = this.requireAccount()
    if (!account.layout.contains(file)) throw new Error('数据库路径不属于当前账号')
    return account.pool.reader(file)
  }

  protected writer(file: string): Connection {
    const account = this.requireAccount()
    if (!account.layout.contains(file)) throw new Error('数据库路径不属于当前账号')
    return account.pool.writer(file)
  }

  /** Runs a read query and returns rows in the legacy string encoding. */
  protected legacyRows(file: string, sql: string, params: unknown[] = []): Record<string, string>[] {
    const statement = this.reader(file).prepare(sql)
    if (!statement.reader) return []
    const columns = statement.columns().map((column) => column.name)
    const rows = statement.raw(true).all(...params) as SqlValue[][]
    return rows.map((values) => encodeLegacyRow(columns, values))
  }

  protected get layout(): AccountLayout {
    return this.requireAccount().layout
  }

  // ---------------------------------------------------------------- catalogue

  async listMessageDbs(): Promise<{ success: boolean; data?: string[]; error?: string }> {
    return this.guard(() => ({ success: true, data: this.layout.messageDbs() }))
  }

  async listMediaDbs(): Promise<{ success: boolean; data?: string[]; error?: string }> {
    return this.guard(() => ({ success: true, data: this.layout.mediaDbs() }))
  }

  /** Default database of a query kind when the caller gives no path. */
  protected defaultDbForKind(kind: string): string | null {
    switch (String(kind || '').toLowerCase()) {
      case 'contact': return this.layout.contactDb
      case 'session': return this.layout.sessionDb
      case 'emoticon': return this.layout.emoticonDb
      default: return null
    }
  }

  protected resolveKindPath(kind: string, path: string | null | undefined): string | null {
    const explicit = String(path || '').trim()
    if (explicit) return explicit
    return this.defaultDbForKind(kind)
  }

  async listTables(kind: string, dbPath = ''): Promise<{ success: boolean; tables?: string[]; error?: string }> {
    return this.guard(() => {
      const file = this.resolveKindPath(kind, dbPath)
      if (!file || !existsSync(file)) return { success: true, tables: [] }
      const tables = this.reader(file)
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name`)
        .pluck()
        .all() as string[]
      return { success: true, tables }
    })
  }

  async getMessageTableColumns(dbPath: string, tableName: string): Promise<{ success: boolean; columns?: string[]; error?: string }> {
    return this.guard(() => {
      if (!dbPath || !existsSync(dbPath)) return { success: true, columns: [] }
      const columns = this.reader(dbPath)
        .prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid')
        .pluck()
        .all(tableName) as string[]
      return { success: true, columns }
    })
  }

  /**
   * Runs caller-supplied SQL against one database. Only read statements are
   * accepted. Unlike the legacy host, bound parameters are honoured.
   */
  async execQuery(kind: string, path: string | null, sql: string, params: unknown[] = []): Promise<{ success: boolean; rows?: any[]; error?: string }> {
    return this.guard(() => {
      // The same guard as the legacy host: reading, export and analysis never
      // write to WeChat's databases through this path.
      const decision = wcdbReadOnlyGuard.assertSqlAllowed(sql, { operation: 'execQuery', table: kind, path: path || null })
      if (!decision.allowed) return { success: false, error: `只读上下文拒绝写语句：${decision.reason || decision.kind}` }
      const file = this.resolveKindPath(kind, path)
      // A missing database is an error, as in the legacy engine, rather than an empty result.
      if (!file || !existsSync(file)) return { success: false, error: '执行查询失败：数据库文件不存在' }
      try {
        return { success: true, rows: this.legacyRows(file, sql, Array.isArray(params) ? params : []) }
      } catch (error) {
        return { success: false, error: `执行查询失败：${error instanceof Error ? error.message : String(error)}` }
      }
    })
  }

  // ---------------------------------------------------------------- error envelope

  protected async guard<T extends { success: boolean }>(run: () => T | Promise<T>): Promise<T | { success: false; error: string }> {
    try {
      return await run()
    } catch (error) {
      if (error instanceof NotConnectedError) return { success: false, error: NOT_CONNECTED }
      return fail(error)
    }
  }
}

export class NotConnectedError extends Error {
  constructor() {
    super(NOT_CONNECTED)
  }
}

/** Page-1 salt of an encrypted database (first 16 bytes) as hex, or null. */
export function readSalt(file: string): string | null {
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const salt = Buffer.alloc(16)
    return readSync(fd, salt, 0, 16, 0) === 16 ? salt.toString('hex') : null
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

export const joinPath = join
