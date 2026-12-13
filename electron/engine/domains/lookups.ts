import { existsSync } from 'node:fs'
import * as fzstd from 'fzstd'
import type { EngineContext } from '../core/EngineCore'
import { encodeLegacyRow, type SqlValue } from '../core/legacyValues'
import { asBig, compareKeys, MessageTables, sortKeys, type LegacyRow, type MessageKey, type MessageTable, type SendFlags } from './messageTables'

type Row = Record<string, string>

/**
 * Message lookups: single messages, paged and type-filtered lists, table
 * metadata, the media stream, and per-session type and date statistics.
 *
 * Table discovery, sender resolution and row encoding are shared with the
 * messages domain through `MessageTables`; this module only adds the selection,
 * aggregation and projection rules of each request
 * (docs/engine/specs/lookups.md).
 */
export class LookupsDomain {
  private readonly displayNames = new Map<string, string>()

  constructor(private readonly ctx: EngineContext, private readonly tables: MessageTables) {
    ctx.onClose(() => this.displayNames.clear())
  }

  // ------------------------------------------------------------ message lists

  async getMessages(sessionId: string, limit: number, offset: number): Promise<{ success: boolean; messages?: LegacyRow[]; error?: string }> {
    return this.ctx.guard(() => ({
      success: true,
      messages: this.page(String(sessionId ?? ''), '', [], false, toInt(limit), Math.max(0, toInt(offset)), 'both'),
    }))
  }

  async getMessageById(sessionId: string, localId: number): Promise<{ success: boolean; message?: LegacyRow; error?: string }> {
    return this.ctx.guard(() => {
      const id = toInt(localId)
      for (const table of this.tables.tablesFor(String(sessionId ?? ''))) {
        const { rows } = this.tables.readRows(table, 'WHERE local_id = ?', [id], NEWEST_FIRST, 1, 0, 'computed')
        if (rows.length > 0) return { success: true, message: sortKeys(rows[0]) }
      }
      return { success: false, error: '未找到消息' }
    })
  }

  async getMessageByServerId(sessionId: string, svrid: string): Promise<{ success: boolean; row?: Row | null; error?: string }> {
    return this.ctx.guard(() => {
      const text = String(svrid ?? '').trim()
      if (!/^-?\d+$/.test(text)) return { success: true, row: null }
      let serverId: bigint
      try {
        serverId = BigInt(text)
      } catch {
        return { success: true, row: null }
      }
      for (const table of this.tables.tablesFor(String(sessionId ?? ''))) {
        const values = this.ctx.reader(table.dbPath)
          .prepare(`SELECT local_type, message_content, compress_content FROM ${quoted(table.tableName)} WHERE server_id = ? ORDER BY create_time DESC, sort_seq DESC, local_id DESC LIMIT 1`)
          .raw(true)
          .get(serverId) as SqlValue[] | undefined
        if (values) return { success: true, row: encodeLegacyRow(['compress_content', 'local_type', 'message_content'], [values[2], values[0], values[1]]) }
      }
      return { success: true, row: null }
    })
  }

  async getMessagesByType(
    sessionId: string,
    localType: number,
    ascending: boolean,
    limit: number,
    offset: number,
  ): Promise<{ success: boolean; rows?: Row[]; error?: string }> {
    return this.ctx.guard(() => {
      const rows = this.page(String(sessionId ?? ''), 'WHERE local_type = ?', [typeValue(localType)], Boolean(ascending), toInt(limit), Math.max(0, toInt(offset)))
        .map((row) => {
          const out: Row = {}
          for (const [key, value] of Object.entries(row)) {
            if (key === '_db_path') out.db_path = value
            else if (key !== 'sender_username') out[key] = value
          }
          return sortKeys(out)
        })
      return { success: true, rows }
    })
  }

  // ------------------------------------------------------------ table metadata

  async getMessageMeta(dbPath: string, tableName: string, limit: number, offset: number): Promise<{ success: boolean; rows?: Row[]; error?: string }> {
    return this.ctx.guard(() => {
      const file = String(dbPath ?? '')
      const table = String(tableName ?? '')
      if (!file || !table || !this.hasTable(file, table)) return { success: true, rows: [] }
      const max = toInt(limit)
      // computed_is_send: '1' when the sender is the account owner (-1 never matches a rowid).
      const owner = this.tables.ownerSenderId(file) ?? -1n
      const sql = `SELECT create_time, local_type, real_sender_id, CASE WHEN real_sender_id = ? THEN 1 ELSE 0 END AS computed_is_send FROM ${quoted(table)} ORDER BY create_time ASC, local_id ASC LIMIT ? OFFSET ?`
      return { success: true, rows: this.ctx.legacyRows(file, sql, [owner, max > 0 ? max : -1, Math.max(0, toInt(offset))]) }
    })
  }

  async getMessageTableTimeRange(dbPath: string, tableName: string): Promise<{ success: boolean; data?: { column: string; first_ts: number; last_ts: number }; error?: string }> {
    return this.ctx.guard(() => {
      const file = String(dbPath ?? '')
      const table = String(tableName ?? '')
      // An absent table or shard reports no column, as the legacy engine did.
      const empty = { column: '', first_ts: 0, last_ts: 0 }
      if (!file || !table || !this.hasTable(file, table)) return { success: true, data: empty }
      const bounds = this.ctx.reader(file)
        .prepare(`SELECT min(create_time), max(create_time) FROM ${quoted(table)}`)
        .raw(true)
        .get() as SqlValue[]
      return { success: true, data: { column: 'create_time', first_ts: Number(bounds[0] ?? 0), last_ts: Number(bounds[1] ?? 0) } }
    })
  }

  async getTableSchema(kind: string, dbPath: string, tableName: string): Promise<{ success: boolean; schema?: string; error?: string }> {
    return this.ctx.guard(() => {
      const file = this.databaseFor(kind, dbPath)
      const table = String(tableName ?? '')
      if (!file || !table || !existsSync(file)) return { success: false, error: 'table_not_found' }
      const sql = this.ctx.reader(file)
        .prepare(`SELECT sql FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?`)
        .pluck()
        .get(table) as string | null
      return typeof sql === 'string' ? { success: true, schema: sql } : { success: false, error: 'table_not_found' }
    })
  }

  // ------------------------------------------------------------ media stream

  async getMediaStream(options?: MediaStreamOptions): Promise<MediaStreamPage | { success: false; error: string }> {
    return this.ctx.guard(() => {
      const startedAt = Date.now()
      const requested = String(options?.sessionId ?? '').trim()
      const mediaType = String(options?.mediaType ?? 'all').trim()
      const scanned = mediaType === 'image' ? [3] : mediaType === 'video' ? [43] : [3, 43]
      const begin = Math.max(0, toInt(options?.beginTimestamp))
      const end = Math.max(0, toInt(options?.endTimestamp))
      const offset = Math.max(0, toInt(options?.offset))
      const limit = Math.min(1200, Math.max(40, toInt(options?.limit) || 240))
      const nativeLimit = Math.min(1200, Math.max(limit, Math.min(Math.max(limit * 4, 320), 720)))
      const sessionIds = requested ? [requested] : this.sessionUsernames()
      const candidates = this.mediaRows(sessionIds, scanned, begin, end, offset, nativeLimit)
      const window = candidates.slice(offset, offset + nativeLimit + 1)
      const nativeHasMore = window.length > nativeLimit
      const chosen = window.slice(0, nativeLimit)
      const names = this.resolveDisplayNames([...new Set(chosen.map((row) => row.sessionId))])
      const items = chosen.map((row) => mediaItem(row, names))
      const page = items.slice(0, limit)
      const nextOffset = offset + page.length
      // Diagnostics keep the 1.x field names; this engine has no page cache.
      const result: MediaStreamPage = {
        success: true, items: page, nextOffset,
        hasMore: nextOffset > offset && (nativeHasMore || page.length < items.length),
        nativeRows: items.length, nativeLimit, pageCacheHit: false, streamSource: 'native',
        elapsedMs: Date.now() - startedAt,
      }
      return result
    })
  }

  private sessionUsernames(): string[] {
    const rows = this.ctx.legacyRows(this.ctx.account().layout.sessionDb, 'SELECT username FROM SessionTable ORDER BY sort_timestamp DESC')
    return rows.map((row) => row.username).filter(Boolean)
  }

  /** Rows of the requested media types across sessions, newest first, offset included. */
  private mediaRows(sessionIds: string[], types: number[], begin: number, end: number, offset: number, nativeLimit: number): MediaCandidate[] {
    const fetch = offset + nativeLimit + 1
    const conditions = [`(local_type & 4294967295) IN (${types.map(() => '?').join(',')})`]
    const filters: unknown[] = [...types]
    if (begin > 0) { conditions.push('create_time >= ?'); filters.push(begin) }
    if (end > 0) { conditions.push('create_time <= ?'); filters.push(end) }
    const merged: MediaCandidate[] = []
    for (const sessionId of sessionIds) {
      for (const table of this.tables.tablesFor(sessionId)) {
        const sql = `SELECT local_id, server_id, local_type, sort_seq, create_time, real_sender_id, message_content, compress_content, packed_info_data FROM ${quoted(table.tableName)}`
          + ` WHERE ${conditions.join(' AND ')} ORDER BY create_time DESC, sort_seq DESC, local_id DESC LIMIT ?`
        const rows = this.ctx.reader(table.dbPath).prepare(sql).all(...filters, fetch) as Array<Record<string, SqlValue>>
        for (const row of rows) {
          merged.push({
            sessionId,
            localType: asBig(row.local_type),
            localId: asBig(row.local_id),
            serverId: row.server_id,
            createTime: asBig(row.create_time),
            senderId: row.real_sender_id,
            content: row.message_content,
            compress: row.compress_content,
            packed: row.packed_info_data,
            key: [asBig(row.create_time), asBig(row.sort_seq), asBig(row.local_id)],
          })
        }
      }
    }
    merged.sort((a, b) => compareKeys(b.key, a.key))
    return merged
  }

  private resolveDisplayNames(ids: string[]): Map<string, string> {
    const names = new Map<string, string>()
    const missing = ids.filter((id) => !this.displayNames.has(id))
    const file = this.ctx.account().layout.contactDb
    if (missing.length > 0 && existsSync(file)) {
      for (const chunk of chunks(missing)) {
        const sql = `SELECT username, remark, nick_name FROM contact WHERE username IN (${chunk.map(() => '?').join(',')})`
        for (const row of this.ctx.legacyRows(file, sql, chunk)) {
          const display = row.remark.trim() || row.nick_name.trim() || row.username
          if (row.username) this.displayNames.set(row.username, display)
        }
      }
    }
    for (const id of ids) names.set(id, this.displayNames.get(id) || id)
    return names
  }

  // ------------------------------------------------------------ type statistics

  async getSessionMessageTypeStats(
    sessionId: string,
    beginTimestamp: number,
    endTimestamp: number,
  ): Promise<{ success: boolean; data?: Record<string, number>; error?: string }> {
    return this.ctx.guard(() => ({
      success: true,
      data: this.typeStats(String(sessionId ?? ''), normalizeTimestamp(beginTimestamp), normalizeTimestamp(endTimestamp), true),
    }))
  }

  async getSessionMessageTypeStatsBatch(
    sessionIds: string[],
    options?: { beginTimestamp?: number; endTimestamp?: number; quickMode?: boolean; includeGroupSenderCount?: boolean },
  ): Promise<{ success: boolean; data?: Record<string, Record<string, number>>; error?: string }> {
    return this.ctx.guard(() => {
      const ids = normalizeIds(sessionIds)
      const begin = normalizeTimestamp(options?.beginTimestamp)
      const end = normalizeTimestamp(options?.endTimestamp)
      const includeGroupSenderCount = options?.includeGroupSenderCount !== false
      const data: Record<string, Record<string, number>> = {}
      for (const id of ids) data[id] = this.typeStats(id, begin, end, includeGroupSenderCount)
      return { success: true, data }
    })
  }

  private typeStats(sessionId: string, begin: number, end: number, includeGroupSenderCount: boolean): Record<string, number> {
    const counters: Record<string, number> = {}
    for (const bucket of TYPE_BUCKETS) counters[bucket.key] = 0
    const isGroup = sessionId.endsWith('@chatroom')
    let total = 0
    let first = 0
    let last = 0
    let myMessages = 0
    const senders = new Set<string>()
    for (const table of this.tables.tablesFor(sessionId)) {
      const conditions: string[] = []
      const range: unknown[] = []
      if (begin > 0) { conditions.push('create_time >= ?'); range.push(begin) }
      if (end > 0) { conditions.push('create_time <= ?'); range.push(end) }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
      const sums = TYPE_BUCKETS.map((bucket) => `coalesce(sum(CASE WHEN local_type IN (${bucket.types.map(() => '?').join(',')}) THEN 1 ELSE 0 END), 0)`)
      // The owner's own messages in a group: sender is the owner's Name2Id row.
      const mine = 'coalesce(sum(CASE WHEN real_sender_id = ? THEN 1 ELSE 0 END), 0)'
      const owner = isGroup ? (this.tables.ownerSenderId(table.dbPath) ?? -1n) : -1n
      const sql = `SELECT count(*), min(create_time), max(create_time), ${mine}, ${sums.join(', ')} FROM ${quoted(table.tableName)} ${where}`
      const values = this.ctx.reader(table.dbPath).prepare(sql).raw(true).get(owner, ...TYPE_BUCKETS.flatMap((bucket) => bucket.types), ...range) as SqlValue[]
      total += Number(values[0] ?? 0)
      const tableFirst = Number(values[1] ?? 0)
      const tableLast = Number(values[2] ?? 0)
      if (tableFirst > 0 && (first === 0 || tableFirst < first)) first = tableFirst
      if (tableLast > last) last = tableLast
      myMessages += Number(values[3] ?? 0)
      TYPE_BUCKETS.forEach((bucket, index) => { counters[bucket.key] += Number(values[index + 4] ?? 0) })
      if (isGroup && includeGroupSenderCount) {
        for (const name of this.groupSenders(table, where, range)) senders.add(name)
      }
    }
    return sortKeys({
      ...counters,
      total_messages: total,
      first_timestamp: first,
      last_timestamp: last,
      group_my_messages: isGroup ? myMessages : 0,
      group_sender_count: isGroup && includeGroupSenderCount ? senders.size : 0,
    })
  }

  private groupSenders(table: MessageTable, where: string, range: unknown[]): string[] {
    const condition = where ? `${where} AND real_sender_id IS NOT NULL AND real_sender_id <> 0` : 'WHERE real_sender_id IS NOT NULL AND real_sender_id <> 0'
    const ids = this.ctx.reader(table.dbPath)
      .prepare(`SELECT DISTINCT real_sender_id FROM ${quoted(table.tableName)} ${condition}`)
      .pluck()
      .all(...range) as Array<bigint | number>
    return ids.map((id) => this.tables.senderName(table.dbPath, id) || `#${id}`)
  }

  // ------------------------------------------------------------ date statistics

  async getSessionMessageDateCounts(sessionId: string): Promise<{ success: boolean; counts?: Record<string, number>; error?: string }> {
    return this.ctx.guard(() => ({ success: true, counts: this.dateCounts(String(sessionId ?? '')) }))
  }

  async getSessionMessageDateCountsBatch(sessionIds: string[]): Promise<{ success: boolean; data?: Record<string, Record<string, number>>; error?: string }> {
    return this.ctx.guard(() => {
      const data: Record<string, Record<string, number>> = {}
      for (const id of normalizeIds(sessionIds)) data[id] = this.dateCounts(id)
      return { success: true, data }
    })
  }

  private dateCounts(sessionId: string): Record<string, number> {
    const counts = new Map<string, number>()
    for (const table of this.tables.tablesFor(sessionId)) {
      const rows = this.ctx.reader(table.dbPath)
        .prepare(`SELECT create_time, count(*) FROM ${quoted(table.tableName)} GROUP BY create_time`)
        .raw(true)
        .all() as Array<[SqlValue, SqlValue]>
      for (const [time, count] of rows) {
        if (time === null || time === undefined) continue
        const day = localDay(Number(time))
        counts.set(day, (counts.get(day) ?? 0) + Number(count ?? 0))
      }
    }
    return sortKeys(Object.fromEntries(counts) as Record<string, number>)
  }

  // ------------------------------------------------------------ helpers

  /**
   * Merged, ordered and paged rows of one session. Every table is read up to
   * the end of the requested window; `limit <= 0` reads the remaining rows.
   */
  private page(sessionId: string, whereSql: string, params: unknown[], ascending: boolean, limit: number, offset: number, sendFlags: SendFlags = 'none'): LegacyRow[] {
    const tables = this.tables.tablesFor(sessionId)
    if (tables.length === 0) return []
    const order = ascending ? OLDEST_FIRST : NEWEST_FIRST
    const fetch = limit > 0 ? offset + limit : -1
    const merged: Array<{ row: LegacyRow; key: MessageKey }> = []
    for (const table of tables) {
      const { rows, keys } = this.tables.readRows(table, whereSql, params, order, fetch, 0, sendFlags)
      rows.forEach((row, index) => merged.push({ row, key: keys[index] }))
    }
    merged.sort((a, b) => (ascending ? compareKeys(a.key, b.key) : compareKeys(b.key, a.key)))
    const end = limit > 0 ? offset + limit : undefined
    return merged.slice(offset, end).map((entry) => sortKeys(entry.row))
  }

  /** False for an absent table and for a shard file that does not exist. */
  private hasTable(file: string, table: string): boolean {
    if (!existsSync(file)) return false
    const found = this.ctx.reader(file).prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table)
    return found !== undefined
  }

  private databaseFor(kind: string, dbPath: string): string {
    const explicit = String(dbPath ?? '').trim()
    if (explicit) return explicit
    const layout = this.ctx.account().layout
    switch (String(kind ?? '').toLowerCase()) {
      case 'contact': return layout.contactDb
      case 'session': return layout.sessionDb
      case 'emoticon': return layout.emoticonDb
      default: return ''
    }
  }
}

// ------------------------------------------------------------ media stream types

/** Request of one media page; an absent session id means every session. */
interface MediaStreamOptions {
  offset?: number; limit?: number
  sessionId?: string; mediaType?: 'image' | 'video' | 'all'
  beginTimestamp?: number; endTimestamp?: number
}

/** One media page with the scan diagnostics the renderer logs. */
interface MediaStreamPage {
  success: true; items: MediaItem[]; nextOffset: number; hasMore: boolean
  nativeRows: number; nativeLimit: number; pageCacheHit: boolean; streamSource: string; elapsedMs: number
}

interface MediaItem {
  sessionId: string
  sessionDisplayName: string
  mediaType: 'image' | 'video'
  localId: number
  serverId: string | undefined
  createTime: number
  localType: number
  senderUsername: string | undefined
  isSend: null
  imageMd5: string | undefined
  imageDatName: string | undefined
  videoMd5: string | undefined
  content: string | undefined
}

interface MediaCandidate {
  sessionId: string
  localType: bigint
  localId: bigint
  serverId: SqlValue
  createTime: bigint
  senderId: SqlValue
  content: SqlValue
  compress: SqlValue
  packed: SqlValue
  key: MessageKey
}

function mediaItem(row: MediaCandidate, names: Map<string, string>): MediaItem {
  const lowType = Number(row.localType & 0xffffffffn)
  const isVideo = lowType === 43
  const text = decodeContent(row.compress, row.content)
  const packed = printable(row.packed)
  const packedMd5 = hexFrom(packed)
  const md5 = (packedMd5 || (isVideo ? videoDigest(text) : imageDigest(text))) || ''
  // Video text is returned only when it was needed for the digest or is stored
  // as plain XML; compressed bodies stay out of the page (legacy behaviour).
  const rawText = typeof row.content === 'string' ? row.content : ''
  const plainXml = rawText !== '' && (rawText.includes('<') || rawText.includes('md5') || rawText.includes('videomsg'))
  const videoText = packedMd5 ? (plainXml ? rawText : '') : text
  const item: MediaItem = {
    sessionId: row.sessionId,
    sessionDisplayName: names.get(row.sessionId) || row.sessionId,
    mediaType: isVideo ? 'video' : 'image',
    localId: Number(row.localId),
    serverId: row.serverId === null || row.serverId === undefined || row.serverId === '' ? undefined : String(row.serverId),
    createTime: Number(row.createTime),
    localType: Number(row.localType),
    senderUsername: row.senderId === null || row.senderId === undefined || row.senderId === '' ? undefined : String(row.senderId),
    isSend: null,
    imageMd5: isVideo ? undefined : md5 || undefined,
    imageDatName: isVideo ? undefined : (imageName(text) || datName(packed) || firstHexRun(packed)) || undefined,
    videoMd5: isVideo ? md5 || undefined : undefined,
    content: isVideo ? videoText || undefined : undefined,
  }
  return item
}

// ------------------------------------------------------------ value helpers

const NEWEST_FIRST = 'ORDER BY create_time DESC, sort_seq DESC, local_id DESC'
const OLDEST_FIRST = 'ORDER BY create_time ASC, sort_seq ASC, local_id ASC'

/** App-message subtypes that describe an attached file, as full `local_type` values. */
const TYPE_BUCKETS: Array<{ key: string; types: bigint[] }> = [
  { key: 'image_messages', types: [3n] },
  { key: 'voice_messages', types: [34n] },
  { key: 'video_messages', types: [43n] },
  { key: 'emoji_messages', types: [47n] },
  { key: 'call_messages', types: [50n] },
  { key: 'file_messages', types: [25769803825n, 34359738417n, 103079215153n] },
  { key: 'transfer_messages', types: [8589934592049n] },
  { key: 'red_packet_messages', types: [8594229559345n] },
]

const quoted = (table: string): string => `"${table.replace(/"/g, '""')}"`

const toInt = (value: unknown): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0
}

/** Full 64-bit `local_type` value of a request argument. */
function typeValue(value: unknown): bigint {
  if (typeof value === 'bigint') return value
  const text = typeof value === 'number' ? String(Math.trunc(value)) : String(value ?? '').trim()
  if (!/^-?\d+$/.test(text)) return 0n
  try {
    return BigInt(text)
  } catch {
    return 0n
  }
}

/** Seconds since the epoch, with milliseconds folded into seconds and the int32 ceiling applied. */
function normalizeTimestamp(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return 0
  const seconds = parsed > 1e12 ? Math.floor(parsed / 1000) : Math.floor(parsed)
  return Math.min(Math.max(seconds, 0), 2147483647)
}

function normalizeIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const ids: string[] = []
  for (const entry of value) {
    const id = String(entry ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

function* chunks(ids: string[]): Generator<string[]> {
  for (let index = 0; index < ids.length; index += 500) yield ids.slice(index, index + 500)
}

const pad = (value: number): string => String(value).padStart(2, '0')

/** Local calendar date (YYYY-MM-DD) of a Unix timestamp in seconds. */
function localDay(seconds: number): string {
  const date = new Date(seconds * 1000)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Decompressed or decoded message text of one media row; `compress_content` wins when present. */
function decodeContent(compress: SqlValue, content: SqlValue): string {
  const preferred = textOf(compress)
  return preferred || textOf(content)
}

function textOf(value: SqlValue): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') {
    const text = value.trim()
    if (text.length > 16 && text.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(text)) {
      const inflated = inflate(Buffer.from(text, 'hex'))
      if (inflated !== null) return inflated
    }
    return value
  }
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  const buffer = Buffer.from(value)
  const inflated = inflate(buffer)
  if (inflated !== null) return inflated
  return buffer.toString('utf8').replace(/\uFFFD/g, '')
}

/** zstd payload as UTF-8, or null when the bytes are not a zstd frame. */
function inflate(buffer: Buffer): string | null {
  if (buffer.length < 4 || buffer[0] !== 0x28 || buffer[1] !== 0xb5 || buffer[2] !== 0x2f || buffer[3] !== 0xfd) return null
  try {
    return Buffer.from(fzstd.decompress(buffer)).toString('utf8')
  } catch {
    return null
  }
}

function xmlValue(xml: string, tag: string): string {
  if (!xml) return ''
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(xml)
  return match ? String(match[1] || '').replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '').trim() : ''
}

function imageDigest(xml: string): string {
  const tagged = xmlValue(xml, 'md5') || xmlValue(xml, 'imgmd5')
  if (tagged) return tagged
  return /(?:md5|imgmd5)\s*=\s*['"]?([0-9a-fA-F]{16,64})/.exec(xml)?.[1] || ''
}

function videoDigest(xml: string): string {
  const tagged = xmlValue(xml, 'rawmd5') || xmlValue(xml, 'videomd5') || xmlValue(xml, 'newmd5') || xmlValue(xml, 'md5')
  const candidate = tagged || /(?:rawmd5|videomd5|newmd5|md5)\s*=\s*['"]?([0-9a-fA-F]{16,64})/.exec(xml)?.[1] || ''
  return /([0-9a-fA-F]{16,64})/.exec(candidate.replace(/^.*[\\/]/, '').replace(/\.(?:mp4|mov|m4v|avi|mkv|flv|dat)$/i, ''))?.[1]?.toLowerCase() || ''
}

function imageName(xml: string): string {
  const candidate = xmlValue(xml, 'imgname') || xmlValue(xml, 'cdnmidimgurl')
  if (!candidate) return ''
  const base = candidate.replace(/^.*[\\/]/, '').replace(/\.(?:t\.)?dat$/i, '')
  return (/([0-9a-fA-F]{16,64})/.exec(base)?.[1] || base).trim().toLowerCase()
}

/** Printable characters of a packed-info buffer; other bytes become spaces. */
function printable(value: SqlValue): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  const bytes = typeof value === 'string' ? Buffer.from(value, 'latin1') : Buffer.from(value)
  let out = ''
  for (const byte of bytes) out += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ' '
  return out
}

/** First 16-64 character hexadecimal token of packed-info text, preferring 32. */
function hexFrom(packed: string): string {
  const runs = packed.match(/[0-9a-fA-F]{16,64}/g) ?? []
  const chosen = runs.find((run) => run.length === 32) ?? runs[0]
  return chosen ? chosen.toLowerCase() : ''
}

/** First 16-64 character hexadecimal run of packed-info text, lowercased. */
function firstHexRun(packed: string): string {
  return (/([0-9a-fA-F]{16,64})/.exec(packed)?.[1] || '').toLowerCase()
}

/** Media file name stored in packed-info text as `<name>[.t].dat`. */
function datName(packed: string): string {
  return (/([0-9a-fA-F]{8,})(?:\.t)?\.dat/i.exec(packed)?.[1] || '').toLowerCase()
}
