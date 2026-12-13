import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { EngineContext } from '../core/EngineCore'
import { openEncrypted, type Connection } from '../db/cipher'
import type { MessageTables } from './messageTables'

/**
 * Media domain: voice records, hardlink resolution, emoticon lookups and
 * Moments reads. Specification: docs/engine/specs/media.md.
 *
 * All SQL uses bound parameters and quotes table names that were read from
 * `sqlite_master`. Databases outside the open account (an explicit account
 * directory passed by the caller) are opened read-only with the account key.
 */

type Post = Record<string, unknown>

const LOOKUP_CHUNK = 500

const asInt = (value: unknown): number => {
  const number = Number(value)
  return Number.isFinite(number) ? Math.trunc(number) : 0
}

const asText = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value).trim()

const quoteName = (name: string): string => `"${name.replace(/"/g, '""')}"`

const signedBigInt = (value: unknown): bigint | null => {
  const token = asText(value)
  if (!/^-?\d+$/.test(token)) return null
  const parsed = BigInt(token)
  return parsed === 0n ? null : parsed
}

/** SQLite stores 64-bit integers signed; large snowflake ids arrive as unsigned text. */
const sqlInteger = (value: bigint): bigint =>
  value > 9223372036854775807n ? value - 18446744073709551616n : value

const toBig = (value: unknown): bigint => {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value))
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim())
  return 0n
}

/**
 * Moments time: the id is a snowflake whose low 23 bits are a sequence and
 * whose upper bits are milliseconds. The legacy engine reported
 * `floor(milliseconds / 1000)`; the XML `<createTime>` element is not used.
 */
export const momentTime = (tid: bigint): number => {
  const unsigned = tid < 0n ? tid + 18446744073709551616n : tid
  return Math.floor(Number(unsigned >> 23n) / 1000)
}

interface MediaCatalog {
  version: bigint
  names: string[]
}

interface VoiceMeta {
  table: string
  nameTable: string
  userNameColumn: string
  data: string | null
  chat: string | null
  time: string | null
  localId: string | null
  svrId: string | null
}

interface VoiceLookup {
  candidates: string[]
  createTime: number
  localId: number
  svrId: unknown
}

const firstMatch = (columns: string[], candidates: string[]): string | null => {
  for (const candidate of candidates) {
    const found = columns.find((column) => column.toLowerCase() === candidate)
    if (found) return found
  }
  return null
}

export class MediaDomain {
  private catalogs = new Map<string, MediaCatalog>()
  private columnsByTable = new Map<string, string[]>()
  private voiceMetaByFile = new Map<string, VoiceMeta | null>()
  private auxiliary = new Map<string, Connection>()

  constructor(private readonly ctx: EngineContext, readonly tables: MessageTables) {
    ctx.onClose(() => {
      this.catalogs.clear()
      this.columnsByTable.clear()
      this.voiceMetaByFile.clear()
      for (const db of this.auxiliary.values()) {
        try { db.close() } catch { /* already closed */ }
      }
      this.auxiliary.clear()
    })
  }

  // ------------------------------------------------------------ plumbing

  /** Read handle for a database; files outside the open account need their own key. */
  private connection(file: string): Connection {
    if (this.ctx.account().layout.contains(file)) return this.ctx.reader(file)
    const cached = this.auxiliary.get(file)
    if (cached?.open) return cached
    const passphrase = this.ctx.account().passphrase
    if (!passphrase) throw new Error('数据库密钥不可用')
    const db = openEncrypted(file, { kind: 'passphrase', hex: passphrase }, { readonly: true })
    this.auxiliary.set(file, db)
    return db
  }

  private tableNames(file: string): string[] {
    const db = this.connection(file)
    const version = BigInt(db.pragma('schema_version', { simple: true }) as bigint | number)
    const cached = this.catalogs.get(file)
    if (cached && cached.version === version) return cached.names
    const names = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
      .pluck()
      .all() as string[]
    this.catalogs.set(file, { version, names })
    return names
  }

  private pickTable(file: string, prefix: string, newest = false): string | null {
    const wanted = prefix.toLowerCase()
    const names = this.tableNames(file).filter((name) => name.toLowerCase().startsWith(wanted))
    if (names.length === 0) return null
    return newest ? names[names.length - 1] : names[0]
  }

  private tableColumns(file: string, table: string): string[] {
    const key = `${file.toLowerCase()}\u0000${table.toLowerCase()}`
    const cached = this.columnsByTable.get(key)
    if (cached) return cached
    const columns = this.connection(file)
      .prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid')
      .pluck()
      .all(table) as string[]
    this.columnsByTable.set(key, columns)
    return columns
  }

  private exists(file: string): boolean {
    try {
      return existsSync(file)
    } catch {
      return false
    }
  }

  // ------------------------------------------------------------ voice

  private voiceMeta(file: string): VoiceMeta | null {
    if (this.voiceMetaByFile.has(file)) return this.voiceMetaByFile.get(file) ?? null
    let meta: VoiceMeta | null = null
    if (this.exists(file)) {
      const table = this.pickTable(file, 'voiceinfo')
      const nameTable = this.pickTable(file, 'name2id')
      if (table && nameTable) {
        const voiceColumns = this.tableColumns(file, table)
        const nameColumns = this.tableColumns(file, nameTable)
        const userNameColumn = firstMatch(nameColumns, ['user_name', 'username'])
        if (userNameColumn) meta = {
          table,
          nameTable,
          userNameColumn,
          data: firstMatch(voiceColumns, ['voice_data', 'voicebuf', 'voice_data_blob', 'data', 'buf']),
          chat: firstMatch(voiceColumns, ['chat_name_id', 'chatnameid', 'chat_nameid']),
          time: firstMatch(voiceColumns, ['create_time', 'createtime', 'time']),
          localId: firstMatch(voiceColumns, ['local_id', 'localid', 'msg_local_id', 'msglocal_id']),
          svrId: firstMatch(voiceColumns, ['svr_id', 'svrid', 'msg_svr_id', 'server_id', 'serverid']),
        }
      }
    }
    this.voiceMetaByFile.set(file, meta)
    return meta
  }

  private chatIds(file: string, meta: VoiceMeta, candidates: string[]): bigint[] {
    const ids: bigint[] = []
    const db = this.connection(file)
    for (let offset = 0; offset < candidates.length; offset += LOOKUP_CHUNK) {
      const chunk = candidates.slice(offset, offset + LOOKUP_CHUNK)
      const marks = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT ${quoteName(meta.userNameColumn)}, rowid FROM ${quoteName(meta.nameTable)} WHERE ${quoteName(meta.userNameColumn)} IN (${marks})`)
        .raw(true)
        .all(...chunk) as unknown[][]
      const byName = new Map<string, bigint>()
      for (const row of rows) byName.set(asText(row[0]), toBig(row[1]))
      // Preserve the candidate order rather than the result order.
      for (const name of chunk) {
        const id = byName.get(name)
        if (id !== undefined) ids.push(id)
      }
    }
    return ids
  }

  private queryHex(file: string, sql: string, params: unknown[]): string | null {
    const value = this.connection(file).prepare(sql).pluck().get(...params) as unknown
    const hex = asText(value)
    return hex ? hex.toLowerCase() : null
  }

  private findVoice(lookup: VoiceLookup): string | null {
    const candidates = [...new Set(lookup.candidates.map(asText).filter(Boolean))]
    const mediaDbs = this.ctx.account().layout.mediaDbs()
    for (const file of mediaDbs) {
      if (!this.exists(file)) continue
      const meta = this.voiceMeta(file)
      if (!meta || !meta.data) continue
      const table = quoteName(meta.table)
      const data = `hex(${quoteName(meta.data)})`
      const ids = meta.chat && candidates.length > 0 ? this.chatIds(file, meta, candidates) : []
      const svrId = signedBigInt(lookup.svrId)
      if (svrId !== null && meta.svrId) {
        const svrColumn = quoteName(meta.svrId)
        if (meta.chat) {
          const chatColumn = quoteName(meta.chat)
          for (const id of ids) {
            const hex = this.queryHex(file, `SELECT ${data} FROM ${table} WHERE ${chatColumn} = ? AND ${svrColumn} = ? LIMIT 1`,
              [id, sqlInteger(svrId)])
            if (hex) return hex
          }
        }
        const hex = this.queryHex(file, `SELECT ${data} FROM ${table} WHERE ${svrColumn} = ? LIMIT 1`, [sqlInteger(svrId)])
        if (hex) return hex
      }
      if (lookup.createTime > 0 && meta.chat && meta.time) {
        for (const id of ids) {
          if (lookup.localId > 0 && meta.localId) {
            const exact = this.queryHex(file,
              `SELECT ${data} FROM ${table} WHERE ${quoteName(meta.chat)} = ? AND ${quoteName(meta.time)} = ? AND ${quoteName(meta.localId)} = ? LIMIT 1`,
              [id, lookup.createTime, lookup.localId])
            if (exact) return exact
          }
          const byTime = this.connection(file)
            .prepare(`SELECT ${data} FROM ${table} WHERE ${quoteName(meta.chat)} = ? AND ${quoteName(meta.time)} = ? ORDER BY ${quoteName(meta.localId ?? 'rowid')} ASC LIMIT 1`)
            .pluck()
            .get(id, lookup.createTime) as unknown
          const hex = asText(byTime).toLowerCase()
          if (hex) return hex
        }
        if (ids.length === 0) {
          const byTime = this.connection(file)
            .prepare(`SELECT ${data} FROM ${table} WHERE ${quoteName(meta.time)} = ? LIMIT 1`)
            .pluck()
            .get(lookup.createTime) as unknown
          const hex = asText(byTime).toLowerCase()
          if (hex) return hex
        }
      }
    }
    return null
  }

  async getVoiceData(
    sessionId: string,
    createTime: number,
    candidates: string[],
    localId = 0,
    svrId: string | number = 0,
  ): Promise<{ success: boolean; hex?: string; error?: string }> {
    return this.ctx.guard(() => {
      const hex = this.findVoice({
        candidates: Array.isArray(candidates) ? candidates : sessionId ? [sessionId] : [],
        createTime: asInt(createTime),
        localId: asInt(localId),
        svrId,
      })
      return hex ? { success: true, hex } : { success: true }
    })
  }

  async getVoiceDataBatch(
    requests: Array<{ session_id: string; create_time: number; local_id?: number; svr_id?: string | number; candidates?: string[] }>,
  ): Promise<{ success: boolean; rows?: Array<{ index: number; hex?: string }>; error?: string }> {
    return this.ctx.guard(() => {
      if (!Array.isArray(requests)) return { success: false, error: '参数错误: requests 必须是数组' }
      const rows: Array<{ index: number; hex?: string }> = []
      requests.forEach((request, index) => {
        const hex = this.findVoice({
          candidates: Array.isArray(request?.candidates) ? request.candidates : request?.session_id ? [request.session_id] : [],
          createTime: asInt(request?.create_time),
          localId: asInt(request?.local_id),
          svrId: request?.svr_id ?? 0,
        })
        rows.push(hex ? { index, hex } : { index })
      })
      return { success: true, rows }
    })
  }

  async getMediaSchemaSummary(dbPath: string): Promise<{ success: boolean; data?: Record<string, string>; error?: string }> {
    return this.ctx.guard(() => {
      const explicit = asText(dbPath)
      const file = explicit || this.ctx.account().layout.mediaDbs()[0] || ''
      if (!file || !this.exists(file)) return { success: true, data: {} }
      const meta = this.voiceMeta(file)
      if (!meta) return { success: true, data: {} }
      const data: Record<string, string> = {
        voice_table: meta.table,
        name2id_table: meta.nameTable,
      }
      if (meta.data) data.data_col = meta.data
      if (meta.chat) data.chat_name_id_col = meta.chat
      if (meta.time) data.time_col = meta.time
      if (meta.localId) data.local_id_col = meta.localId
      if (meta.svrId) data.svr_id_col = meta.svrId
      return { success: true, data }
    })
  }

  // ------------------------------------------------------------ hardlinks

  private accountRoot(accountDir: string): string | null {
    const explicit = asText(accountDir)
    if (!explicit) return this.ctx.account().layout.accountDir
    if (this.exists(join(explicit, 'db_storage'))) return explicit
    if (explicit.toLowerCase().endsWith('db_storage') && this.exists(explicit)) return join(explicit, '..')
    return explicit
  }

  private hardlinkFile(candidate?: string): string | null {
    const explicit = asText(candidate)
    if (explicit && this.exists(explicit)) return explicit
    const fallback = this.ctx.account().layout.hardlinkDb
    return this.exists(fallback) ? fallback : null
  }

  private imageHardlink(md5: string, accountDir: string): Record<string, string> {
    const root = this.accountRoot(accountDir)
    if (!root) return {}
    const dbPath = [join(root, 'db_storage', 'hardlink', 'hardlink.db'), join(root, 'hardlink', 'hardlink.db')]
      .find((file) => this.exists(file))
    if (!dbPath) return {}
    const table = this.pickTable(dbPath, 'image_hardlink_info', true)
    if (!table) return {}
    const row = this.connection(dbPath)
      .prepare(`SELECT dir1, dir2, file_name FROM ${quoteName(table)} WHERE lower(md5) = lower(?) LIMIT 1`)
      .raw(true)
      .get(md5) as unknown[] | undefined
    if (!row) return {}
    const dir1 = row[0]
    const dir2 = row[1]
    const fileName = asText(row[2])
    if (!fileName) return {}
    const dirTable = this.pickTable(dbPath, 'dir2id')
    if (!dirTable) return {}
    const username = asText(this.connection(dbPath)
      .prepare(`SELECT username FROM ${quoteName(dirTable)} WHERE rowid = ? LIMIT 1`)
      .pluck()
      .get(toBig(dir2)) as unknown)
    if (!username) return {}
    const fullPath = this.imagePath(root, username, dir1, fileName)
    if (!fullPath) return {}
    return {
      hardlink_db_path: dbPath,
      dir1: asText(dir1),
      dir2: asText(dir2),
      file_name: fileName,
      full_path: fullPath,
    }
  }

  /** Candidate on-disk locations of an image, most specific first. */
  private imagePath(root: string, username: string, dir1: unknown, fileName: string): string | null {
    const raw = asText(dir1)
    const folders = [raw]
    if (/^\d{6}$/.test(raw)) folders.push(`${raw.slice(0, 4)}-${raw.slice(4)}`)
    if (/^\d{8}$/.test(raw)) folders.push(`${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`)
    for (const folder of folders) {
      const candidates = [
        join(root, 'msg', 'attach', username, folder, 'Img', fileName),
        join(root, 'msg', 'attach', username, folder, fileName),
        join(root, 'msg', 'attach', folder, 'Img', fileName),
      ]
      const found = candidates.find((file) => this.exists(file))
      if (found) return found
    }
    return null
  }

  private videoHardlink(md5: string, dbPath?: string): Record<string, string> {
    const file = this.hardlinkFile(dbPath)
    if (!file) return {}
    const table = this.pickTable(file, 'video_hardlink_info', true)
    if (!table) return {}
    const row = this.connection(file)
      .prepare(`SELECT md5, file_name FROM ${quoteName(table)} WHERE lower(md5) = lower(?) LIMIT 1`)
      .raw(true)
      .get(md5) as unknown[] | undefined
    if (!row) return {}
    const resolved = asText(row[0]).toLowerCase()
    if (!resolved) return {}
    return {
      db_path: file,
      file_name: asText(row[1]),
      resolved_md5: resolved,
    }
  }

  async resolveImageHardlink(md5: string, accountDir?: string): Promise<{ success: boolean; data?: Record<string, string>; error?: string }> {
    return this.ctx.guard(() => {
      const wanted = asText(md5).toLowerCase()
      if (!wanted) return { success: false, error: 'md5 为空' }
      return { success: true, data: this.imageHardlink(wanted, asText(accountDir)) }
    })
  }

  async resolveImageHardlinkBatch(
    requests: Array<{ md5: string; accountDir?: string }>,
  ): Promise<{ success: boolean; rows?: Array<{ index: number; md5: string; success: boolean; data?: Record<string, string>; error?: string }>; error?: string }> {
    return this.ctx.guard(() => {
      if (!Array.isArray(requests)) return { success: false, error: '参数错误: requests 必须是数组' }
      const rows = requests.map((request, index) => {
        const md5 = asText(request?.md5).toLowerCase()
        if (!md5) return { index, md5: '', success: false, error: 'md5 为空' }
        return { index, md5, success: true, data: this.imageHardlink(md5, asText(request?.accountDir)) }
      })
      return { success: true, rows }
    })
  }

  async resolveVideoHardlinkMd5(md5: string, dbPath?: string): Promise<{ success: boolean; data?: Record<string, string>; error?: string }> {
    return this.ctx.guard(() => {
      const wanted = asText(md5).toLowerCase()
      if (!wanted) return { success: false, error: 'md5 为空' }
      return { success: true, data: this.videoHardlink(wanted, asText(dbPath)) }
    })
  }

  async resolveVideoHardlinkMd5Batch(
    requests: Array<{ md5: string; dbPath?: string }>,
  ): Promise<{ success: boolean; rows?: Array<{ index: number; md5: string; success: boolean; data?: Record<string, string>; error?: string }>; error?: string }> {
    return this.ctx.guard(() => {
      if (!Array.isArray(requests)) return { success: false, error: '参数错误: requests 必须是数组' }
      const rows = requests.map((request, index) => {
        const md5 = asText(request?.md5).toLowerCase()
        if (!md5) return { index, md5: '', success: false, error: 'md5 为空' }
        return { index, md5, success: true, data: this.videoHardlink(md5, asText(request?.dbPath)) }
      })
      return { success: true, rows }
    })
  }

  // ------------------------------------------------------------ emoticons

  private emoticonFile(dbPath: string): string | null {
    const explicit = asText(dbPath)
    if (explicit && this.exists(explicit)) return explicit
    const fallback = this.ctx.account().layout.emoticonDb
    return this.exists(fallback) ? fallback : null
  }

  private emoticonUrl(file: string | null, md5: string): string {
    if (!file || !md5) return ''
    const table = this.pickTable(file, 'knonstoreemoticontable')
    if (!table) return ''
    const db = this.connection(file)
    const byText = asText(db
      .prepare(`SELECT cdn_url FROM ${quoteName(table)} WHERE md5 = ? COLLATE NOCASE LIMIT 1`)
      .pluck()
      .get(md5) as unknown)
    if (byText) return byText
    return asText(db
      .prepare(`SELECT cdn_url FROM ${quoteName(table)} WHERE lower(hex(md5)) = lower(?) LIMIT 1`)
      .pluck()
      .get(md5) as unknown)
  }

  private emoticonCaption(file: string | null, md5: string): string {
    if (!file || !md5) return ''
    const table = this.pickTable(file, 'kstoreemoticoncaptionstable')
    if (!table) return ''
    return asText(this.connection(file)
      .prepare(`SELECT caption_ FROM ${quoteName(table)} WHERE md5_ = ? COLLATE NOCASE LIMIT 1`)
      .pluck()
      .get(md5) as unknown)
  }

  async getEmoticonCdnUrl(dbPath: string, md5: string): Promise<{ success: boolean; url?: string; error?: string }> {
    return this.ctx.guard(() => {
      const url = this.emoticonUrl(this.emoticonFile(dbPath), asText(md5).toLowerCase())
      return url ? { success: true, url } : { success: true }
    })
  }

  async getEmoticonCaption(dbPath: string, md5: string): Promise<{ success: boolean; caption?: string; error?: string }> {
    return this.ctx.guard(() => {
      const caption = this.emoticonCaption(this.emoticonFile(dbPath), asText(md5).toLowerCase())
      return caption ? { success: true, caption } : { success: true }
    })
  }

  async getEmoticonCaptionStrict(md5: string): Promise<{ success: boolean; caption?: string; error?: string }> {
    return this.ctx.guard(() => {
      const file = this.emoticonFile('')
      const caption = this.emoticonCaption(file, asText(md5).toLowerCase())
      return caption ? { success: true, caption } : { success: true }
    })
  }

  // ------------------------------------------------------------ Moments

  private snsTable(): { file: string; table: string } | null {
    const file = this.ctx.account().layout.snsDb
    if (!this.exists(file)) return null
    const table = this.pickTable(file, 'snstimeline')
    return table ? { file, table } : null
  }

  async getSnsTimeline(
    limit: number,
    offset: number,
    usernames?: string[],
    keyword?: string,
    startTime?: number,
    endTime?: number,
  ): Promise<{ success: boolean; timeline?: Post[]; error?: string }> {
    return this.ctx.guard(() => {
      const source = this.snsTable()
      if (!source) return { success: true, timeline: [] }
      const wanted = new Set((Array.isArray(usernames) ? usernames : []).map(asText).filter(Boolean))
      const max = Math.max(1, asInt(limit) || 20)
      const skip = Math.max(0, asInt(offset))
      const begin = asInt(startTime)
      const end = asInt(endTime)
      // Case-sensitive match on the stored description text, as in the legacy engine
      // (measured on a real profile with ten keywords).
      const needle = asText(keyword)
      const cursor = this.connection(source.file)
        .prepare(`SELECT tid, user_name, content FROM ${quoteName(source.table)} ORDER BY tid DESC`)
        .raw(true)
        .iterate() as IterableIterator<unknown[]>
      const timeline: Post[] = []
      let matched = 0
      for (const values of cursor) {
        const tid = toBig(values[0])
        const time = momentTime(tid)
        if (begin > 0 && time < begin) break
        if (end > 0 && time > end) continue
        const author = asText(values[1])
        if (wanted.size > 0 && !wanted.has(author)) continue
        const post = parseMoment(asText(values[2]), tid, time, author).post
        if (needle && !String(post.contentDesc).includes(needle)) continue
        if (matched++ < skip) continue
        timeline.push(post)
        if (timeline.length >= max) break
      }
      return { success: true, timeline }
    })
  }

  async getSnsAnnualStats(beginTimestamp: number, endTimestamp: number): Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }> {
    return this.ctx.guard(() => {
      const source = this.snsTable()
      const begin = asInt(beginTimestamp)
      const end = asInt(endTimestamp)
      const owner = this.ctx.account().wxid
      const typeCounts: Record<string, number> = {}
      const likers = new Map<string, number>()
      const liked = new Map<string, number>()
      let total = 0
      if (source) {
        const cursor = this.connection(source.file)
          .prepare(`SELECT tid, user_name, content FROM ${quoteName(source.table)} ORDER BY tid DESC`)
          .raw(true)
          .iterate() as IterableIterator<unknown[]>
        for (const values of cursor) {
          const tid = toBig(values[0])
          const time = momentTime(tid)
          // Inclusive bounds with no open end: (0, 0) selects nothing, as in the legacy engine.
          if (time < begin) break
          if (time > end) continue
          const author = asText(values[1])
          const { post, likerUsernames } = parseMoment(asText(values[2]), tid, time, author)
          if (author === owner) {
            // The owner's own posts: count, types, and who liked them.
            total += 1
            const type = String(post.type ?? 0)
            typeCounts[type] = (typeCounts[type] ?? 0) + 1
            for (const liker of likerUsernames) {
              if (liker) likers.set(liker, (likers.get(liker) ?? 0) + 1)
            }
          } else if (author && likerUsernames.includes(owner)) {
            // Other people's posts the owner liked, counted once per post.
            liked.set(author, (liked.get(author) ?? 0) + 1)
          }
        }
      }
      return {
        success: true,
        data: {
          totalPosts: total,
          typeCounts,
          topLikers: rank(likers),
          topLiked: rank(liked),
        },
      }
    })
  }

  async getSnsUsernames(): Promise<{ success: boolean; usernames?: string[]; error?: string }> {
    return this.ctx.guard(() => {
      const source = this.snsTable()
      if (!source) return { success: true, usernames: [] }
      const usernames = this.connection(source.file)
        .prepare(`SELECT DISTINCT user_name FROM ${quoteName(source.table)} WHERE user_name <> '' ORDER BY user_name`)
        .pluck()
        .all()
        .map((value) => asText(value))
        .filter(Boolean)
      return { success: true, usernames }
    })
  }

  async getSnsExportStats(myWxid?: string): Promise<{ success: boolean; data?: { totalPosts: number; totalFriends: number; myPosts: number | null }; error?: string }> {
    return this.ctx.guard(() => {
      const source = this.snsTable()
      const mine = asText(myWxid)
      if (!source) return { success: true, data: { totalPosts: 0, totalFriends: 0, myPosts: mine ? 0 : null } }
      const db = this.connection(source.file)
      const table = quoteName(source.table)
      const totalPosts = Number(db.prepare(`SELECT COUNT(1) FROM ${table}`).pluck().get() as unknown) || 0
      const totalFriends = Number(db.prepare(`SELECT COUNT(DISTINCT user_name) FROM ${table}`).pluck().get() as unknown) || 0
      const myPosts = mine
        ? Number(db.prepare(`SELECT COUNT(1) FROM ${table} WHERE user_name = ?`).pluck().get(mine) as unknown) || 0
        : null
      return { success: true, data: { totalPosts, totalFriends, myPosts } }
    })
  }
}

// ------------------------------------------------------------ Moment XML

interface XmlElement {
  name: string
  attributes: Map<string, string>
  children: XmlElement[]
  text: string
  innerStart: number
  innerEnd: number
}

const decodeEntities = (value: string): string =>
  value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeCodePoint(Number.parseInt(dec, 10)))
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')

const safeCodePoint = (code: number): string => {
  try {
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  } catch {
    return ''
  }
}

const tagEnd = (source: string, from: number): number => {
  let quote = ''
  for (let i = from; i < source.length; i += 1) {
    const char = source[i]
    if (quote) {
      if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '>') return i
  }
  return source.length
}

/** Minimal tolerant XML reader that keeps source offsets for inner XML. */
const parseXml = (source: string): XmlElement | null => {
  const stack: XmlElement[] = []
  let root: XmlElement | null = null
  let cursor = 0
  const appendText = (value: string): void => {
    const current = stack[stack.length - 1]
    if (current) current.text += value
  }
  while (cursor < source.length) {
    const open = source.indexOf('<', cursor)
    if (open < 0) {
      appendText(decodeEntities(source.slice(cursor)))
      break
    }
    if (open > cursor) appendText(decodeEntities(source.slice(cursor, open)))
    if (source.startsWith('<!--', open)) {
      const close = source.indexOf('-->', open + 4)
      cursor = close < 0 ? source.length : close + 3
      continue
    }
    if (source.startsWith('<![CDATA[', open)) {
      const close = source.indexOf(']]>', open + 9)
      appendText(source.slice(open + 9, close < 0 ? source.length : close))
      cursor = close < 0 ? source.length : close + 3
      continue
    }
    if (source.startsWith('<?', open) || source.startsWith('<!', open)) {
      const close = source.indexOf('>', open + 2)
      cursor = close < 0 ? source.length : close + 1
      continue
    }
    const end = tagEnd(source, open + 1)
    const raw = source.slice(open + 1, end)
    if (source.startsWith('</', open)) {
      const name = raw.replace(/^\//, '').trim().toLowerCase()
      const index = [...stack].reverse().findIndex((node) => node.name.toLowerCase() === name)
      if (index >= 0) {
        const position = stack.length - 1 - index
        while (stack.length > position) {
          const node = stack.pop() as XmlElement
          if (node.innerEnd < 0) node.innerEnd = open
        }
      }
      cursor = end + 1
      continue
    }
    const selfClosing = raw.trimEnd().endsWith('/')
    const body = selfClosing ? raw.trimEnd().slice(0, -1) : raw
    const name = (/^[^\s/>]+/.exec(body.trim())?.[0] ?? '').trim()
    cursor = end + 1
    if (!name) continue
    const node: XmlElement = {
      name,
      attributes: readAttributes(body.slice(body.indexOf(name) + name.length)),
      children: [],
      text: '',
      innerStart: end + 1,
      innerEnd: selfClosing ? end + 1 : -1,
    }
    const parent = stack[stack.length - 1]
    if (parent) parent.children.push(node)
    else if (!root) root = node
    if (!selfClosing) stack.push(node)
  }
  while (stack.length > 0) {
    const node = stack.pop() as XmlElement
    if (node.innerEnd < 0) node.innerEnd = source.length
  }
  return root
}

const readAttributes = (source: string): Map<string, string> => {
  const attributes = new Map<string, string>()
  const pattern = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source)) !== null) {
    const value = match[3] !== undefined ? match[3] : match[4] ?? ''
    attributes.set(match[1].toLowerCase(), decodeEntities(value))
  }
  return attributes
}

const children = (node: XmlElement | undefined, name: string): XmlElement[] =>
  node ? node.children.filter((child) => child.name.toLowerCase() === name.toLowerCase()) : []

const child = (node: XmlElement | undefined, name: string): XmlElement | undefined => children(node, name)[0]

const childText = (node: XmlElement | undefined, name: string): string => asText(child(node, name)?.text)

/** Inner source text of an element, without entity decoding or trimming. */
const rawInner = (source: string, node: XmlElement | undefined): string =>
  node ? source.slice(node.innerStart, node.innerEnd) : ''

/** First descendant element with the given name, depth first. */
const descendant = (node: XmlElement | undefined, name: string): XmlElement | undefined => {
  if (!node) return undefined
  for (const entry of node.children) {
    if (entry.name.toLowerCase() === name.toLowerCase()) return entry
    const found = descendant(entry, name)
    if (found) return found
  }
  return undefined
}

/** Every descendant element with the given name, in document order. */
const descendants = (node: XmlElement | undefined, name: string, out: XmlElement[] = []): XmlElement[] => {
  for (const entry of node?.children ?? []) {
    if (entry.name.toLowerCase() === name.toLowerCase()) out.push(entry)
    else descendants(entry, name, out)
  }
  return out
}

const attr = (node: XmlElement | undefined, name: string): string =>
  node ? asText(node.attributes.get(name.toLowerCase())) : ''

interface MediaItem {
  url: string
  thumb: string
  md5: string
  token: string
  key: string
  encIdx: string
  livePhoto?: Omit<MediaItem, 'livePhoto'>
}

/**
 * One media entry. URLs are entity-decoded source text; a live photo reads its
 * liveMedia element, with md5 from the url attribute and no CDN token or key.
 * These rules were measured against the legacy engine on a real profile.
 */
const readMediaItem = (source: string, node: XmlElement): MediaItem => {
  const urlNode = child(node, 'url')
  const thumbNode = child(node, 'thumb')
  const item: MediaItem = {
    url: decodeEntities(rawInner(source, urlNode)),
    thumb: decodeEntities(rawInner(source, thumbNode)),
    md5: attr(urlNode, 'md5') || attr(thumbNode, 'md5'),
    token: attr(urlNode, 'token') || attr(thumbNode, 'token'),
    key: attr(urlNode, 'key') || attr(thumbNode, 'key'),
    encIdx: attr(urlNode, 'enc_idx') || attr(thumbNode, 'enc_idx'),
  }
  // Live photos: <LivePhoto><liveMedia>…</liveMedia></LivePhoto> (real-profile census, 527 entries).
  const live = descendant(node, 'liveMedia')
  if (live) {
    const liveUrl = child(live, 'url')
    item.livePhoto = {
      url: decodeEntities(rawInner(source, liveUrl)),
      thumb: decodeEntities(rawInner(source, child(live, 'thumb'))),
      md5: attr(liveUrl, 'md5'),
      token: '',
      key: '',
      encIdx: '',
    }
  }
  return item
}

const userComments = (root: XmlElement, listName: string): XmlElement[] => {
  const list = child(root, listName)
  if (!list) return []
  const direct = children(list, 'user_comment')
  if (direct.length > 0) return direct
  return list.children
}

const parseMoment = (content: string, tid: bigint, time: number, columnAuthor: string): { post: Post; likerUsernames: string[] } => {
  const root = parseXml(content)
  const fallbackId = tid.toString()
  if (!root) {
    return {
      post: {
        id: fallbackId,
        tid: fallbackId,
        username: columnAuthor,
        nickname: '',
        createTime: time,
        contentDesc: '',
        type: 0,
        media: [],
        likes: [],
        comments: [],
        rawXml: content,
      },
      likerUsernames: [],
    }
  }
  // WeChat stores <SnsDataItem><TimelineObject>…</TimelineObject><LocalExtraInfo>…</LocalExtraInfo></SnsDataItem>:
  // the post in TimelineObject, nickname, likes and comments in LocalExtraInfo.
  // A bare TimelineObject document holds everything in one element.
  const timelineNode = root.name.toLowerCase() === 'timelineobject' ? root : child(root, 'TimelineObject') ?? root
  const extraNode = child(root, 'LocalExtraInfo') ?? timelineNode
  const contentObject = child(timelineNode, 'ContentObject')
  const mediaList = child(contentObject, 'mediaList')
  // Finder feeds and lives leave <mediaList/> empty and carry their cover as a
  // <media> element deeper in ContentObject.
  const listed = children(mediaList, 'media')
  const mediaNodes = listed.length > 0 ? listed : descendants(contentObject, 'media')
  const media = mediaNodes.map((node) => readMediaItem(content, node))
  const likeNodes = userComments(extraNode, 'like_user_list')
  // Text fields of likes and comments are the stored text, not decoded or trimmed.
  const likes = likeNodes.map((node) => rawInner(content, child(node, 'nickname')))
  const likerUsernames = likeNodes.map((node) => childText(node, 'username') || childText(node, 'nickname')).filter(Boolean)
  const commentNodes = userComments(extraNode, 'comment_user_list')
  const nicknames = new Map<string, string>()
  for (const node of commentNodes) {
    const username = childText(node, 'username')
    const nickname = rawInner(content, child(node, 'nickname'))
    if (username && nickname) nicknames.set(username, nickname)
  }
  const comments = commentNodes.map((node) => ({
    // The legacy engine never filled comment ids; replies point at ref_comment_id ('0' for none).
    id: '',
    nickname: rawInner(content, child(node, 'nickname')),
    content: rawInner(content, child(node, 'content')),
    refCommentId: rawInner(content, child(node, 'ref_comment_id')),
    refNickname: nicknames.get(childText(node, 'ref_username')) ?? '',
    emojis: children(child(node, 'emojilist'), 'emojiinfo').map((emoji) => {
      const data = child(emoji, 'sns_emoji_data')
      const raw = (name: string): string => rawInner(content, descendant(data, name))
      return {
        url: raw('extern_url') || raw('url'),
        md5: childText(emoji, 'md5'),
        width: asInt(childText(emoji, 'width')),
        height: asInt(childText(emoji, 'height')),
        encryptUrl: raw('encrypt_url'),
        aesKey: raw('aes_key'),
      }
    }),
  }))
  const id = childText(timelineNode, 'id')
  return {
    post: {
      id: id || fallbackId,
      tid: fallbackId,
      username: asText(columnAuthor) || childText(timelineNode, 'username'),
      nickname: rawInner(content, child(extraNode, 'nickname') ?? child(timelineNode, 'nickname')),
      createTime: time,
      contentDesc: rawInner(content, child(timelineNode, 'contentDesc')),
      type: asInt(childText(contentObject, 'type')),
      media,
      likes,
      comments,
      rawXml: content.slice(timelineNode.innerStart, timelineNode.innerEnd),
    },
    likerUsernames,
  }
}

const rank = (counts: Map<string, number>): Array<{ username: string; count: number }> =>
  [...counts.entries()]
    .filter(([username, count]) => Boolean(username) && count > 0)
    // Ties by username in code-unit order; the legacy engine left them in hash order.
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 3)
    .map(([username, count]) => ({ username, count }))
