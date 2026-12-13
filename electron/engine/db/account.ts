import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * File layout of one WeChat 4.x account directory
 * (docs/engine/specs/storage-format.md, "Directory Layout").
 */
export class AccountLayout {
  readonly storageDir: string

  constructor(readonly accountDir: string) {
    this.storageDir = join(accountDir, 'db_storage')
  }

  exists(): boolean {
    try {
      return statSync(this.storageDir).isDirectory()
    } catch {
      return false
    }
  }

  path(...parts: string[]): string {
    return join(this.storageDir, ...parts)
  }

  get sessionDb(): string { return this.path('session', 'session.db') }
  get contactDb(): string { return this.path('contact', 'contact.db') }
  get emoticonDb(): string { return this.path('emoticon', 'emoticon.db') }
  get hardlinkDb(): string { return this.path('hardlink', 'hardlink.db') }
  get headImageDb(): string { return this.path('head_image', 'head_image.db') }
  get snsDb(): string { return this.path('sns', 'sns.db') }

  private listMessageDir(pattern: RegExp): string[] {
    const dir = this.path('message')
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((name) => pattern.test(name))
      .sort()
      .map((name) => join(dir, name))
  }

  /** Message shards, including official-account shards, in file-name order. */
  messageDbs(): string[] {
    return this.listMessageDir(/^(biz_)?message_\d+\.db$/)
  }

  mediaDbs(): string[] {
    return this.listMessageDir(/^media_\d+\.db$/)
  }

  /** True when `file` is a database inside this account's storage directory. */
  contains(file: string): boolean {
    const normalized = file.replace(/[\\/]+/g, '/').toLowerCase()
    const root = this.storageDir.replace(/[\\/]+/g, '/').toLowerCase() + '/'
    return normalized.startsWith(root) && !normalized.slice(root.length).split('/').includes('..')
  }

  static wxidOf(accountDir: string): string {
    // Account folders are named "<wxid>_<4 hex>"; older layouts use the bare wxid.
    const name = basename(accountDir)
    const match = /^(.+)_[0-9a-f]{4}$/i.exec(name)
    return match ? match[1] : name
  }
}
