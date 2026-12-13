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
export class EngineCore {
  protected account: OpenAccount | null = null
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

  /** Hook for subclasses that keep per-account caches. */
  protected onClosed(): void {}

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
      if (!file || !existsSync(file)) return { success: true, rows: [] }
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
