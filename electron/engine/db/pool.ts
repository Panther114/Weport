import { resolve } from 'node:path'
import { type Connection, type DbKey, openEncrypted } from './cipher'

/**
 * Lazily opened read-only connections, one per database file, plus at most one
 * writer per file for the explicit write operations. Keys are resolved per
 * file so scan-mode accounts (one derived key per database) need no mirror.
 */
export class ConnectionPool {
  private readers = new Map<string, Connection>()
  private writers = new Map<string, Connection>()

  constructor(private readonly keyFor: (file: string) => DbKey | null) {}

  private open(map: Map<string, Connection>, file: string, readonly: boolean): Connection {
    const id = resolve(file).toLowerCase()
    const existing = map.get(id)
    if (existing?.open) return existing
    const key = this.keyFor(file)
    if (!key) throw new Error('no key for database')
    const db = openEncrypted(file, key, { readonly })
    map.set(id, db)
    return db
  }

  reader(file: string): Connection {
    return this.open(this.readers, file, true)
  }

  writer(file: string): Connection {
    return this.open(this.writers, file, false)
  }

  /** Closes the writer of one file, so its changes are checkpointed promptly. */
  releaseWriter(file: string): void {
    const id = resolve(file).toLowerCase()
    const db = this.writers.get(id)
    this.writers.delete(id)
    try { db?.close() } catch { /* already closed */ }
  }

  closeAll(): void {
    for (const db of [...this.readers.values(), ...this.writers.values()]) {
      try { db.close() } catch { /* already closed */ }
    }
    this.readers.clear()
    this.writers.clear()
  }
}
