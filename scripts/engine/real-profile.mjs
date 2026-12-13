// Helpers for local real-profile verification scripts launched through
// real-profile-bridge.cjs. Private copies are created under .cache/ (which is
// gitignored) and must be removed by the caller with removePrivateCopy().

import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..', '..')

export function readBridgeInput() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'))
  if (!/^[0-9a-fA-F]{64}$/.test(String(input.key || ''))) throw new Error('Stored account key is not 64 hex characters.')
  return input
}

export function findAccountDir(dbPath, wxid) {
  const base = String(wxid || '').replace(/_[0-9a-f]{4}$/i, '')
  const entries = fs.readdirSync(dbPath, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  const hit = entries.find((entry) => entry.name === wxid) || entries.find((entry) => base && entry.name.startsWith(base))
  const dir = hit ? path.join(dbPath, hit.name) : null
  if (!dir || !fs.existsSync(path.join(dir, 'db_storage', 'session', 'session.db'))) {
    throw new Error('Saved account directory with db_storage/session/session.db not found.')
  }
  return dir
}

export function listDatabases(storageDir) {
  const out = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.db')) out.push(full)
    }
  }
  walk(storageDir)
  return out
}

/** Copies db_storage (databases with their -wal/-shm files) into a private account directory. */
export function copyAccount(accountDir, label) {
  const target = path.join(ROOT, '.cache', 'private-accounts', `${label}-${process.pid}`, path.basename(accountDir))
  fs.rmSync(path.dirname(target), { recursive: true, force: true })
  const sourceStorage = path.join(accountDir, 'db_storage')
  for (const db of listDatabases(sourceStorage)) {
    const dest = path.join(target, 'db_storage', path.relative(sourceStorage, db))
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(db, dest)
    for (const suffix of ['-wal', '-shm']) if (fs.existsSync(db + suffix)) fs.copyFileSync(db + suffix, dest + suffix)
  }
  return target
}

export function removePrivateCopy(accountCopyDir) {
  // A process that just exited may still hold its files for a moment on Windows.
  fs.rmSync(path.dirname(accountCopyDir), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
}
