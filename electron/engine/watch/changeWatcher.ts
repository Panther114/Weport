import { existsSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'

/** A database file that WeChat changed: its folder under `db_storage` and file name. */
export interface FileChange {
  folder: string
  file: string
}

/** Folders whose databases the watcher observes. */
export const WATCHED_FOLDERS = ['session', 'message', 'contact', 'sns'] as const

/** Quiet period after the last write to a file before it is reported, in milliseconds. */
export const SETTLE_MS = 250

/**
 * Reports changed WeChat databases. WeChat writes in WAL mode, so every
 * committed change appends to `<name>.db-wal`; the watcher observes the
 * storage folders (one non-recursive watch each) and reports a database once
 * its WAL file has been quiet for SETTLE_MS, so a burst of page writes from
 * one transaction becomes one report.
 */
export class ChangeWatcher {
  private watchers: FSWatcher[] = []
  private timers = new Map<string, NodeJS.Timeout>()

  constructor(
    private readonly storageDir: string,
    private readonly report: (change: FileChange) => void,
    private readonly settleMs = SETTLE_MS,
  ) {}

  get running(): boolean {
    return this.watchers.length > 0
  }

  /** Starts watching; returns false when no folder could be watched. */
  start(): boolean {
    this.stop()
    for (const folder of WATCHED_FOLDERS) {
      const dir = join(this.storageDir, folder)
      if (!existsSync(dir)) continue
      try {
        const watcher = watch(dir, { persistent: false }, (_event, name) => {
          const file = String(name ?? '')
          if (file.endsWith('.db-wal')) this.touch(folder, file.slice(0, -'-wal'.length))
        })
        watcher.on('error', () => watcher.close())
        this.watchers.push(watcher)
      } catch {
        // A folder that cannot be watched (removed, no permission) is skipped.
      }
    }
    return this.running
  }

  stop(): void {
    for (const watcher of this.watchers) watcher.close()
    this.watchers = []
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private touch(folder: string, file: string): void {
    const key = `${folder}/${file}`
    const pending = this.timers.get(key)
    if (pending) clearTimeout(pending)
    const timer = setTimeout(() => {
      this.timers.delete(key)
      this.report({ folder, file })
    }, this.settleMs)
    timer.unref?.()
    this.timers.set(key, timer)
  }
}
