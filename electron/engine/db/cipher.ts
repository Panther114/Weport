import Database from 'better-sqlite3-multiple-ciphers'

/**
 * Opening WeChat 4.x databases (SQLCipher 4 page format: 4096-byte pages,
 * PBKDF2-HMAC-SHA512 with 256,000 iterations, HMAC-SHA512, 80 reserved bytes).
 *
 * Two key forms are accepted, independent of how the key was obtained:
 * - `passphrase`: the 32-byte account key as 64 hex digits, applied with
 *   `PRAGMA hexkey` and derived per database from its page-1 salt;
 * - `raw`: an already derived per-database key (64 hex digits) followed by
 *   the database salt (32 hex digits), applied as `x'<key><salt>'`.
 */
export type DbKey = { kind: 'passphrase'; hex: string } | { kind: 'raw'; hex: string }

export type Connection = Database.Database

export interface OpenOptions {
  /** Read-only connections also set `query_only`, so no statement can write. */
  readonly: boolean
  /** Busy timeout in milliseconds while WeChat holds a write lock. */
  busyTimeoutMs?: number
  /** Creates a new, empty encrypted database when the file does not exist (writers only). */
  create?: boolean
}

const PASSPHRASE_HEX = /^[0-9a-fA-F]{64}$/
const RAW_HEX = /^[0-9a-fA-F]{96}$/

export function assertKey(key: DbKey): void {
  const ok = key.kind === 'passphrase' ? PASSPHRASE_HEX.test(key.hex) : RAW_HEX.test(key.hex)
  if (!ok) throw new Error(`invalid ${key.kind} key format`)
}

function applyKey(db: Connection, key: DbKey): void {
  assertKey(key)
  db.pragma(`cipher='sqlcipher'`)
  db.pragma('legacy=4')
  // The key is validated as pure hex above; it cannot terminate the literal.
  if (key.kind === 'passphrase') db.pragma(`hexkey='${key.hex}'`)
  else db.pragma(`key="x'${key.hex}'"`)
}

/** Opens and verifies one encrypted database. Throws when the key does not fit. */
export function openEncrypted(file: string, key: DbKey, options: OpenOptions): Connection {
  const attempt = (readonly: boolean): Connection => {
    const db = new Database(file, { readonly, fileMustExist: !(options.create && !readonly) })
    try {
      applyKey(db, key)
      db.pragma(`busy_timeout=${Math.max(0, Math.floor(options.busyTimeoutMs ?? 5000))}`)
      // Reading the schema forces page-1 decryption and HMAC verification.
      db.prepare('SELECT count(*) FROM sqlite_master').pluck().get()
      if (options.readonly) db.pragma('query_only=1')
      db.defaultSafeIntegers(true)
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }
  if (!options.readonly) return attempt(false)
  try {
    return attempt(true)
  } catch (error) {
    // A WAL database whose -shm file does not exist cannot be opened with
    // SQLITE_OPEN_READONLY. A read-write handle with query_only=1 reads the
    // same committed state and still refuses every write statement.
    if (/unable to open|readonly|SQLITE_CANTOPEN/i.test(String((error as Error)?.message ?? error))) return attempt(false)
    throw error
  }
}
