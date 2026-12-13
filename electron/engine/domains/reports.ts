import { existsSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import type { EngineContext } from '../core/EngineCore'
import type { SqlValue } from '../core/legacyValues'
import { MessageTables, type MessageTable } from './messageTables'

/**
 * Report statistics over many messages.
 *
 * Every distribution is computed by SQL `GROUP BY` over hour buckets, message
 * type and sender; only the small per-hour result set is merged in JavaScript.
 * Calendar fields use the process's local time zone, as the legacy host did
 * (its C runtime's localtime); the goldens are recorded and replayed in UTC.
 */

const INT32_MAX = 2147483647
const HOUR_SECONDS = 3600
const DAY_SECONDS = 86400
const CONVERSATION_GAP = 3600
/** Phrase list sizes of the legacy host. */
const DUAL_PHRASES = 50
const ANNUAL_PHRASES = 32

interface Calendar {
  year: number
  month: number
  hour: number
  weekday: number
  date: string
  monthKey: string
}

const calendarCache = new Map<number, Calendar>()
const TWO_DIGITS = '2-digit'
const calendarFormat = new Intl.DateTimeFormat('en-GB', {
  hourCycle: 'h23', year: 'numeric', month: TWO_DIGITS, day: TWO_DIGITS, hour: TWO_DIGITS, minute: TWO_DIGITS,
})

const pad2 = (value: number): string => String(value).padStart(2, '0')

/** Calendar fields of a Unix timestamp in the report zone. */
function calendarAt(seconds: number): Calendar {
  const bucket = Math.floor(seconds / HOUR_SECONDS)
  const cached = calendarCache.get(bucket)
  if (cached) return cached
  const parts = calendarFormat.formatToParts(new Date(bucket * HOUR_SECONDS * 1000))
  const field = (type: string): number => Number(parts.find((part) => part.type === type)?.value || 0)
  const year = field('year')
  const month = field('month')
  const day = field('day')
  const hour = field('hour') % 24
  // Weekday of the civil date, independent of the machine zone.
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  const calendar: Calendar = {
    year,
    month,
    hour,
    weekday,
    date: `${year}-${pad2(month)}-${pad2(day)}`,
    monthKey: `${year}-${pad2(month)}`,
  }
  calendarCache.set(bucket, calendar)
  return calendar
}

function normalizeTimestamp(value: unknown): number {
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return 0
  const seconds = numeric > 1e12 ? Math.floor(numeric / 1000) : Math.floor(numeric)
  return Math.min(Math.max(seconds, 0), INT32_MAX)
}

interface Range {
  begin: number
  end: number
}

function normalizeRange(beginValue: unknown, endValue: unknown): Range {
  const begin = normalizeTimestamp(beginValue)
  let end = normalizeTimestamp(endValue)
  if (end <= 0) end = normalizeTimestamp(Date.now())
  if (begin > 0 && end < begin) end = begin
  return { begin, end }
}

function toBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number') return BigInt(Math.trunc(value))
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value)
  return 0n
}

/** Low 32 bits of `local_type`: the message type without the app subtype. */
function lowMessageType(value: unknown): number {
  return Number(toBigInt(value) & 0xffffffffn)
}

function textOf(value: unknown): string {
  if (value === null || value === undefined) return ''
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value)
}

function decompressText(value: unknown, compression: unknown): string {
  if (value === null || value === undefined) return ''
  if (Number(compression) === 4) {
    try {
      const buffer = Buffer.isBuffer(value)
        ? value
        : value instanceof Uint8Array
          ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : Buffer.from(String(value), 'binary')
      return zstdDecompressSync(buffer).toString('utf8')
    } catch {
      return ''
    }
  }
  return textOf(value)
}

/** A CJK ideograph; each one counts as a word. */
const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const WHITESPACE = /\s/

/**
 * Words in a text message: every CJK ideograph is one word, and every other
 * run of non-whitespace characters is one word. On English text this is the
 * whitespace token count the legacy host reported; its handling of Chinese
 * text could not be reproduced (docs/engine/specs/reports.md, "Word Count").
 */
function countWords(text: string): number {
  let words = 0
  let inToken = false
  for (const char of text) {
    if (CJK_CHAR.test(char)) {
      words += 1
      inToken = false
    } else if (WHITESPACE.test(char)) {
      inToken = false
    } else if (!inToken) {
      words += 1
      inToken = true
    }
  }
  return words
}

/** Longest phrase, in characters. The legacy limit lies between 26 and 29. */
const PHRASE_MAX_CHARS = 26
const PUNCTUATION_ONLY = /^[\p{P}\p{S}\s]+$/u

/**
 * The phrase a text message contributes: the whole message with whitespace
 * runs collapsed, when it is at least two characters long, is not punctuation
 * alone and is not a sticker code, link or markup.
 */
function phraseCandidate(text: string): string {
  const phrase = text.replace(/\s+/g, ' ').trim()
  const length = [...phrase].length
  if (length < 2 || length > PHRASE_MAX_CHARS || PUNCTUATION_ONLY.test(phrase)) return ''
  if (phrase.startsWith('[') || phrase.includes('http') || phrase.includes('<')) return ''
  return phrase
}

/** Mean of reply delays with six significant digits, as the legacy host printed it. */
function meanDelay(values: number[]): number {
  if (values.length === 0) return 0
  return Number((values.reduce((sum, value) => sum + value, 0) / values.length).toPrecision(6))
}

/**
 * Owner identifier derivation of the legacy host: for a folder beginning with
 * `wxid_`, the text up to the next underscore; otherwise the name without a
 * trailing underscore and four alphanumerics.
 */
/** Footprint request: a time range, the owner, session filters and list limits. */
interface FootprintOptions {
  myWxid?: string
  beginTimestamp?: number
  endTimestamp?: number
  mentionMode?: string
  mentionLimit?: number
  privateLimit?: number
  privateSessionIds?: string[]
  groupSessionIds?: string[]
}

interface HourGroup {
  hour: number
  type: number
  sender: bigint
  count: number
  first: number
  last: number
}

interface SessionAccumulator {
  total: number
  sent: number
  received: number
  lastTime: number
  monthly: Map<number, number>
  senders: Map<string, number>
}

interface AggregateAccumulator {
  total: number
  sent: number
  received: number
  firstTime: number
  lastTime: number
  hourly: Map<number, number>
  weekday: Map<number, number>
  daily: Map<string, number>
  monthly: Map<string, number>
  typeCounts: Map<number, number>
  sessions: Map<string, SessionAccumulator>
}

interface WordRow {
  dbPath: string
  time: number
  sender: bigint
  text: string
  words: number
}

interface StreakResult {
  days: number
  startDate: string
  endDate: string
}

interface TimelineResult {
  initiated: number
  received: number
  responses: number[]
}

const emptyAccumulator = (): AggregateAccumulator => ({
  total: 0, sent: 0, received: 0, firstTime: 0, lastTime: 0,
  hourly: new Map(),
  weekday: new Map(),
  daily: new Map(),
  monthly: new Map(),
  typeCounts: new Map(),
  sessions: new Map(),
})

const emptySession = (): SessionAccumulator => ({
  total: 0,
  sent: 0,
  received: 0,
  lastTime: 0,
  monthly: new Map(),
  senders: new Map(),
})

function numberRecord(map: Map<number, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, count] of map) out[String(key)] = count
  return out
}

/**
 * A count map as a plain object with keys in code-unit order. The legacy engine
 * kept these maps sorted, and callers that stable-sort the entries by count
 * (the group message ranking) rely on that order to break ties.
 */
function stringRecord(map: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const key of [...map.keys()].sort()) out[key] = map.get(key)!
  return out
}

function dayDistance(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`)
  const finish = Date.parse(`${to}T00:00:00Z`)
  return Math.round((finish - start) / (DAY_SECONDS * 1000))
}

function longestStreak(days: Set<string>): StreakResult {
  const ordered = [...days].sort()
  let best = 0
  let bestStart = ''
  let bestEnd = ''
  let run = 0
  let runStart = ''
  let previous = ''
  for (const day of ordered) {
    if (run === 0 || dayDistance(previous, day) !== 1) {
      run = 1
      runStart = day
    } else {
      run += 1
    }
    if (run > best) {
      best = run
      bestStart = runStart
      bestEnd = day
    }
    previous = day
  }
  return { days: best, startDate: bestStart, endDate: bestEnd }
}

export class ReportsDomain {
  constructor(private readonly ctx: EngineContext, private readonly tables: MessageTables) {
    ctx.onClose(() => calendarCache.clear())
  }

  // ------------------------------------------------------------ years

  async getAvailableYears(sessionIds: string[]): Promise<{ success: boolean; data?: number[]; error?: string }> {
    return this.ctx.guard(() => {
      const years = new Set<number>()
      for (const sessionId of this.uniqueSessions(sessionIds)) {
        for (const table of this.tables.tablesFor(sessionId)) {
          const rows = this.ctx.reader(table.dbPath)
            .prepare(`SELECT DISTINCT (create_time / ${HOUR_SECONDS}) AS h FROM "${table.tableName}"`)
            .raw(true)
            .all() as SqlValue[][]
          for (const row of rows) {
            const hour = Number(row[0] ?? 0)
            years.add(calendarAt(hour * HOUR_SECONDS).year)
          }
        }
      }
      return { success: true, data: [...years].sort((a, b) => b - a) }
    })
  }

  // ------------------------------------------------------------ aggregate

  async getAggregateStats(sessionIds: string[], beginTimestamp = 0, endTimestamp = 0): Promise<{ success: boolean; data?: unknown; error?: string }> {
    return this.ctx.guard(() => {
      const sessions = this.uniqueSessions(sessionIds)
      const range = normalizeRange(beginTimestamp, endTimestamp)
      const totals = this.collect(sessions, range, 'id')
      const idMap = sessions.length > 0 ? this.buildIdMap() : {}
      const sessionData: Record<string, unknown> = {}
      for (const [sessionId, session] of totals.sessions) {
        if (session.total <= 0) continue
        sessionData[sessionId] = {
          total: session.total,
          sent: session.sent,
          received: session.received,
          lastTime: session.lastTime,
          monthly: numberRecord(session.monthly),
          senders: stringRecord(session.senders),
        }
      }
      return {
        success: true,
        data: {
          total: totals.total,
          sent: totals.sent,
          received: totals.received,
          firstTime: totals.firstTime,
          lastTime: totals.lastTime,
          typeCounts: numberRecord(totals.typeCounts),
          hourly: numberRecord(totals.hourly),
          weekday: numberRecord(totals.weekday),
          daily: stringRecord(totals.daily),
          monthly: stringRecord(totals.monthly),
          sessions: sessionData,
          idMap,
        },
      }
    })
  }

  async getAnnualReportStats(sessionIds: string[], beginTimestamp = 0, endTimestamp = 0): Promise<{ success: boolean; data?: unknown; error?: string }> {
    return this.ctx.guard(() => {
      const sessions = this.uniqueSessions(sessionIds)
      const range = normalizeRange(beginTimestamp, endTimestamp)
      const totals = this.collect(sessions, range, 'id')
      const sessionData: Record<string, unknown> = {}
      for (const [sessionId, session] of totals.sessions) {
        if (session.total <= 0) continue
        sessionData[sessionId] = {
          total: session.total,
          sent: session.sent,
          received: session.received,
          monthly: numberRecord(session.monthly),
        }
      }
      return {
        success: true,
        data: {
          total: totals.total,
          daily: stringRecord(totals.daily),
          sessions: sessionData,
        },
      }
    })
  }

  // ------------------------------------------------------------ annual extras

  async getAnnualReportExtras(
    sessionIds: string[],
    beginTimestamp = 0,
    endTimestamp = 0,
    peakDayBegin = 0,
    peakDayEnd = 0,
  ): Promise<{ success: boolean; data?: unknown; error?: string }> {
    return this.ctx.guard(() => {
      const sessions = this.uniqueSessions(sessionIds)
      if (sessions.length === 0) return { success: true, data: {} }
      const range = normalizeRange(beginTimestamp, endTimestamp)
      const peakBegin = normalizeTimestamp(peakDayBegin)
      const peakEnd = normalizeTimestamp(peakDayEnd)
      const owner = this.ownerName()
      const heatmap = Array.from({ length: 7 }, () => Array<number>(24).fill(0))
      const midnight: Record<string, number> = {}
      const peakDay: Record<string, number> = {}
      const conversation: Record<string, { initiated: number; received: number }> = {}
      const response: Record<string, { avg: number; count: number; fastest: number }> = {}
      const phraseCounts = new Map<string, number>()
      let bestStreak: StreakResult & { sessionId: string } = { sessionId: '', days: 0, startDate: '', endDate: '' }

      for (const sessionId of sessions) {
        const tables = this.tables.tablesFor(sessionId)
        if (tables.length === 0) continue
        const days = new Set<string>()
        let selfCount = 0
        for (const table of tables) {
          for (const group of this.hourGroups(table, range)) {
            const calendar = calendarAt(group.hour * HOUR_SECONDS)
            heatmap[(calendar.weekday + 6) % 7][calendar.hour] += group.count
            days.add(calendar.date)
            if (calendar.hour >= 0 && calendar.hour < 6) {
              midnight[sessionId] = (midnight[sessionId] || 0) + group.count
            }
            if (this.isOwner(table, group.sender, owner)) selfCount += group.count
          }
          if (peakBegin > 0 && peakEnd >= peakBegin) {
            const count = this.rangeCount(table, peakBegin, peakEnd)
            if (count > 0) peakDay[sessionId] = (peakDay[sessionId] || 0) + count
          }
        }
        const streak = longestStreak(days)
        if (streak.days > bestStreak.days) {
          bestStreak = { sessionId, ...streak }
        }
        if (selfCount <= 0) continue
        const timeline = this.timeline(tables, range, owner)
        // Listed only for chats the owner started at least once (legacy rule).
        if (timeline.initiated > 0) {
          conversation[sessionId] = { initiated: timeline.initiated, received: timeline.received }
        }
        if (timeline.responses.length > 0) {
          response[sessionId] = {
            avg: meanDelay(timeline.responses),
            fastest: Math.min(...timeline.responses),
            count: timeline.responses.length,
          }
        }
        this.walkWordRows(tables, range, (row) => {
          if (!this.isOwnerWordRow(row, owner) || row.words <= 0) return
          const phrase = phraseCandidate(row.text)
          if (phrase) phraseCounts.set(phrase, (phraseCounts.get(phrase) || 0) + 1)
        })
      }

      const topPhrases = this.phraseList(phraseCounts, ANNUAL_PHRASES, 2)

      return {
        success: true,
        data: {
          heatmap,
          midnight,
          peakDay,
          conversation,
          response,
          topPhrases,
          streak: { sessionId: bestStreak.sessionId, days: bestStreak.days, startDate: bestStreak.startDate, endDate: bestStreak.endDate },
        },
      }
    })
  }

  // ------------------------------------------------------------ dual report

  async getDualReportStats(sessionId: string, beginTimestamp = 0, endTimestamp = 0): Promise<{ success: boolean; data?: unknown; error?: string }> {
    return this.ctx.guard(() => {
      const id = String(sessionId || '').trim()
      const range = normalizeRange(beginTimestamp, endTimestamp)
      const tables = id ? this.tables.tablesFor(id) : []
      const owner = this.ownerName()
      const heatmap = Array.from({ length: 7 }, () => Array<number>(24).fill(0))
      const monthly = new Map<number, number>()
      const days = new Set<string>()
      const typeCounts = new Map<number, number>()
      let total = 0
      let selfCount = 0
      for (const table of tables) {
        for (const group of this.hourGroups(table, range)) {
          const calendar = calendarAt(group.hour * HOUR_SECONDS)
          heatmap[(calendar.weekday + 6) % 7][calendar.hour] += group.count
          days.add(calendar.date)
          monthly.set(calendar.month, (monthly.get(calendar.month) || 0) + group.count)
          typeCounts.set(group.type, (typeCounts.get(group.type) || 0) + group.count)
          total += group.count
          if (this.isOwner(table, group.sender, owner)) selfCount += group.count
        }
      }

      let words = 0
      const allPhrases = new Map<string, number>()
      const minePhrases = new Map<string, number>()
      const friendPhrases = new Map<string, number>()
      this.walkWordRows(tables, range, (row) => {
        words += row.words
        const phrase = phraseCandidate(row.text)
        if (!phrase) return
        allPhrases.set(phrase, (allPhrases.get(phrase) || 0) + 1)
        if (this.isOwnerWordRow(row, owner)) {
          minePhrases.set(phrase, (minePhrases.get(phrase) || 0) + 1)
        } else {
          friendPhrases.set(phrase, (friendPhrases.get(phrase) || 0) + 1)
        }
      })

      const streak = longestStreak(days)
      let initiated = 0
      let received = 0
      let responses: number[] = []
      if (selfCount > 0 && tables.length > 0) {
        const timeline = this.timeline(tables, range, owner)
        initiated = timeline.initiated
        received = timeline.received
        responses = timeline.responses
      }

      return {
        success: true,
        data: {
          counts: {
            total,
            words,
            image: typeCounts.get(3) || 0,
            voice: typeCounts.get(34) || 0,
            emoji: typeCounts.get(47) || 0,
          },
          monthly: numberRecord(monthly),
          heatmap,
          streak: { days: streak.days, startDate: streak.startDate, endDate: streak.endDate },
          initiative: { initiated, received },
          response: {
            avg: meanDelay(responses),
            fastest: responses.length > 0 ? Math.min(...responses) : 0,
            slowest: responses.length > 0 ? Math.max(...responses) : 0,
            count: responses.length,
          },
          phrases: selfCount > 0 ? this.phraseList(allPhrases, DUAL_PHRASES, 1) : [],
          myPhrases: selfCount > 0 ? this.phraseList(minePhrases, DUAL_PHRASES, 1) : [],
          friendPhrases: selfCount > 0 ? this.phraseList(friendPhrases, DUAL_PHRASES, 1) : [],
          emojis: [],
        },
      }
    })
  }

  // ------------------------------------------------------------ group report

  async getGroupStats(chatroomId: string, beginTimestamp = 0, endTimestamp = 0): Promise<{ success: boolean; data?: unknown; error?: string }> {
    return this.ctx.guard(() => {
      const id = String(chatroomId || '').trim()
      const range = normalizeRange(beginTimestamp, endTimestamp)
      const totals = this.collect(id ? [id] : [], range, 'name')
      const sessionData: Record<string, unknown> = {}
      const session = totals.sessions.get(id)
      // The legacy host lists a chat room that has message tables even when the
      // range selects none of its messages.
      if (id && session) {
        sessionData[id] = {
          total: session.total,
          sent: session.sent,
          received: session.received,
          senders: stringRecord(session.senders),
        }
      }
      return {
        success: true,
        data: {
          total: totals.total,
          sent: totals.sent,
          received: totals.received,
          hourly: numberRecord(totals.hourly),
          typeCounts: numberRecord(totals.typeCounts),
          sessions: sessionData,
          idMap: {},
        },
      }
    })
  }

  // ------------------------------------------------------------ footprint

  async getMyFootprintStats(options: FootprintOptions = {}): Promise<{ success: boolean; data?: unknown; error?: string }> {
    return this.ctx.guard(() => {
      const startedAt = Date.now()
      const begin = normalizeTimestamp(options?.beginTimestamp)
      const end = normalizeTimestamp(options?.endTimestamp)
      const owner = String(options?.myWxid || '').trim() || this.ownerName()
      const privateIds = this.selectSessions(options?.privateSessionIds, false)
      const groupIds = this.selectSessions(options?.groupSessionIds, true)
      const mentionLimit = this.nonNegative(options?.mentionLimit)
      const privateLimit = this.nonNegative(options?.privateLimit)

      const privateSessions: Array<Record<string, unknown>> = []
      let inboundPeople = 0
      let outboundPeople = 0
      let repliedPeople = 0
      for (const sessionId of privateIds) {
        const tables = this.tables.tablesFor(sessionId)
        if (tables.length === 0) continue
        const summary = this.privateSummary(tables, begin, end, owner)
        if (summary.total <= 0) continue
        inboundPeople += summary.incoming > 0 ? 1 : 0
        outboundPeople += summary.outgoing > 0 ? 1 : 0
        repliedPeople += summary.replied ? 1 : 0
        privateSessions.push({
          session_id: sessionId,
          incoming_count: summary.incoming,
          outgoing_count: summary.outgoing,
          replied: summary.replied,
          first_incoming_ts: summary.firstIncoming,
          first_reply_ts: summary.firstReply,
          latest_ts: summary.latest,
          anchor_local_id: summary.anchorLocalId,
          anchor_create_time: summary.anchorCreateTime,
        })
      }

      const mentions: Array<Record<string, unknown>> = []
      const mentionGroups: Array<Record<string, unknown>> = []
      for (const sessionId of groupIds) {
        const tables = this.tables.tablesFor(sessionId)
        if (tables.length === 0) continue
        let count = 0
        let latest = 0
        for (const table of tables) {
          this.walkMentionRows(table, begin, end, (row) => {
            if (!row.source.includes('atuserlist') || !this.sourceMentions(row.source, owner)) return
            if (this.isOwner(table, row.sender, owner)) return
            count += 1
            latest = Math.max(latest, row.time)
            mentions.push({
              session_id: sessionId,
              local_id: row.localId,
              create_time: row.time,
              sender_username: this.tables.senderName(table.dbPath, row.sender) || String(row.sender),
              message_content: row.content,
              source: row.source,
            })
          })
        }
        if (count > 0) mentionGroups.push({ session_id: sessionId, count, latest_ts: latest })
      }
      mentions.sort((a, b) => Number(b.create_time) - Number(a.create_time) || Number(b.local_id) - Number(a.local_id))

      const mentionTruncated = mentionLimit > 0 && mentions.length > mentionLimit
      if (mentionTruncated) mentions.length = mentionLimit
      const visibleMentions = mentions
      const visibleGroupIds = new Set(visibleMentions.map((item) => String(item.session_id)))
      const visibleGroups = mentionGroups.filter((group) => visibleGroupIds.has(String(group.session_id)))
      const privateTruncated = privateLimit > 0 && privateSessions.length > privateLimit
      if (privateTruncated) privateSessions.length = privateLimit

      // Message shards scanned. The legacy count matched this on the fixture but
      // not on a real profile; see docs/engine/differences.json.
      const scannedDbs = this.tables.shards().filter((file) => existsSync(file)).length
      const elapsedMs = Date.now() - startedAt
      return {
        success: true,
        data: {
          summary: {
            private_inbound_people: inboundPeople,
            private_outbound_people: outboundPeople,
            private_replied_people: repliedPeople,
            private_reply_rate: inboundPeople > 0 ? Math.round((repliedPeople / inboundPeople) * 1000) / 10 : 0,
            mention_count: visibleMentions.length,
            mention_group_count: visibleGroups.length,
          },
          private_sessions: privateSessions,
          mentions: visibleMentions,
          mention_groups: visibleGroups,
          diagnostics: {
            truncated: mentionTruncated || privateTruncated,
            scanned_dbs: scannedDbs,
            elapsed_ms: elapsedMs,
            mention_truncated: mentionTruncated,
            private_truncated: privateTruncated,
          },
        },
      }
    })
  }

  // ------------------------------------------------------------ aggregation internals

  private uniqueSessions(sessionIds: unknown): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const value of Array.isArray(sessionIds) ? sessionIds : []) {
      const id = String(value ?? '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
    return out
  }

  private selectSessions(values: unknown, group: boolean): string[] {
    return this.uniqueSessions(values).filter((id) => (group ? id.endsWith('@chatroom') : !id.endsWith('@chatroom')))
  }

  private nonNegative(value: unknown): number {
    const numeric = Number(value)
    return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : 0
  }

  private ownerName(): string {
    // The same owner identity as every other domain (AccountLayout.wxidOf).
    return this.ctx.account().wxid
  }

  private isOwner(table: MessageTable, sender: bigint, owner: string): boolean {
    if (!owner) return false
    return this.tables.senderName(table.dbPath, sender) === owner
  }

  private isOwnerWordRow(row: WordRow, owner: string): boolean {
    if (!owner) return false
    return this.tables.senderName(row.dbPath, row.sender) === owner
  }

  private rangeClause(begin: number, end: number): { sql: string; params: number[] } {
    const conditions: string[] = []
    const params: number[] = []
    if (begin > 0) {
      conditions.push('create_time >= ?')
      params.push(begin)
    }
    if (end > 0) {
      conditions.push('create_time <= ?')
      params.push(end)
    }
    return { sql: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '', params }
  }

  private hourGroups(table: MessageTable, range: Range): HourGroup[] {
    const clause = this.rangeClause(range.begin, range.end)
    const sql = `SELECT (create_time / ${HOUR_SECONDS}) AS h, local_type, real_sender_id, count(*) AS c,` +
      ` min(create_time) AS lo, max(create_time) AS hi FROM "${table.tableName}" ${clause.sql}` +
      ' GROUP BY h, local_type, real_sender_id'
    const rows = this.ctx.reader(table.dbPath).prepare(sql).raw(true).all(...clause.params) as SqlValue[][]
    const groups: HourGroup[] = []
    for (const row of rows) {
      groups.push({
        hour: Number(row[0] ?? 0),
        type: lowMessageType(row[1]),
        sender: toBigInt(row[2]),
        count: Number(row[3] ?? 0),
        first: Number(row[4] ?? 0),
        last: Number(row[5] ?? 0),
      })
    }
    return groups
  }

  private rangeCount(table: MessageTable, begin: number, end: number): number {
    const row = this.ctx.reader(table.dbPath)
      .prepare(`SELECT count(*) FROM "${table.tableName}" WHERE create_time >= ? AND create_time <= ?`)
      .pluck()
      .get(begin, end) as bigint | number
    return Number(row ?? 0)
  }

  private collect(sessionIds: string[], range: Range, senderMode: 'id' | 'name'): AggregateAccumulator {
    const totals = emptyAccumulator()
    const owner = this.ownerName()
    for (const sessionId of sessionIds) {
      const tables = this.tables.tablesFor(sessionId)
      if (tables.length === 0) continue
      const session = emptySession()
      for (const table of tables) {
        for (const group of this.hourGroups(table, range)) {
          const calendar = calendarAt(group.hour * HOUR_SECONDS)
          const count = group.count
          const senderIsOwner = this.isOwner(table, group.sender, owner)
          totals.total += count
          totals.hourly.set(calendar.hour, (totals.hourly.get(calendar.hour) || 0) + count)
          totals.weekday.set(calendar.weekday, (totals.weekday.get(calendar.weekday) || 0) + count)
          totals.daily.set(calendar.date, (totals.daily.get(calendar.date) || 0) + count)
          totals.monthly.set(calendar.monthKey, (totals.monthly.get(calendar.monthKey) || 0) + count)
          totals.typeCounts.set(group.type, (totals.typeCounts.get(group.type) || 0) + count)
          if (senderIsOwner) {
            totals.sent += count
            session.sent += count
          } else {
            totals.received += count
            session.received += count
          }
          if (totals.firstTime === 0 || group.first < totals.firstTime) totals.firstTime = group.first
          if (group.last > totals.lastTime) totals.lastTime = group.last
          session.total += count
          if (group.last > session.lastTime) session.lastTime = group.last
          session.monthly.set(calendar.month, (session.monthly.get(calendar.month) || 0) + count)
          if (senderMode === 'id') {
            session.senders.set(String(group.sender), (session.senders.get(String(group.sender)) || 0) + count)
          } else {
            // By name, senders whose Name2Id entry is empty are left out (legacy).
            const name = this.tables.senderName(table.dbPath, group.sender)
            if (name) session.senders.set(name, (session.senders.get(name) || 0) + count)
          }
        }
      }
      totals.sessions.set(sessionId, session)
    }
    return totals
  }

  private buildIdMap(): Record<string, string> {
    const map = new Map<string, string>()
    for (const shard of this.tables.shards()) {
      if (!existsSync(shard)) continue
      let rows: Array<{ id: bigint | number; name: string | null }>
      try {
        rows = this.ctx.reader(shard).prepare('SELECT rowid AS id, user_name AS name FROM Name2Id').all() as typeof rows
      } catch {
        continue
      }
      // A later shard overrides an earlier one, empty names included.
      for (const row of rows) map.set(String(row.id), row.name ?? '')
    }
    const out: Record<string, string> = {}
    for (const [id, name] of map) out[id] = name
    return out
  }

  // ------------------------------------------------------------ text internals

  private walkWordRows(tables: MessageTable[], range: Range, visit: (row: WordRow) => void): void {
    const clause = this.rangeClause(range.begin, range.end)
    for (const table of tables) {
      const sql = `SELECT create_time, local_type, real_sender_id, message_content, WCDB_CT_message_content` +
        ` FROM "${table.tableName}" ${clause.sql ? `${clause.sql} AND` : 'WHERE'}` +
        ' (local_type & 4294967295) = 1'
      const rows = this.ctx.reader(table.dbPath).prepare(sql).iterate(...clause.params) as Iterable<Record<string, SqlValue>>
      for (const row of rows) {
        const content = decompressText(row.message_content, row.WCDB_CT_message_content)
        visit({ dbPath: table.dbPath, time: Number(row.create_time ?? 0), sender: toBigInt(row.real_sender_id), text: content, words: countWords(content) })
      }
    }
  }

  /** Phrases by count, descending; equal counts in code-unit order (legacy: hash order). */
  private phraseList(counts: Map<string, number>, limit: number, minCount: number): Array<{ phrase: string; count: number }> {
    return [...counts.entries()]
      .filter(([, count]) => count >= minCount)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, limit)
      .map(([phrase, count]) => ({ phrase, count }))
  }

  private timeline(tables: MessageTable[], range: Range, owner: string): TimelineResult {
    let initiated = 0
    let received = 0
    const responses: number[] = []
    let previousTime = 0
    let previousMine = false
    let hasPrevious = false
    this.walkOrdered(tables, range, (time, sender, table) => {
      const mine = this.isOwner(table, sender, owner)
      if (!hasPrevious || time - previousTime > CONVERSATION_GAP) {
        if (mine) initiated += 1
        else received += 1
      }
      // A reply is the owner's message right after another sender's, within a
      // day, whether or not the gap also starts a new conversation.
      if (hasPrevious && mine && !previousMine) {
        const delay = time - previousTime
        if (delay > 0 && delay < DAY_SECONDS) responses.push(delay)
      }
      previousTime = time
      previousMine = mine
      hasPrevious = true
    })
    return { initiated, received, responses }
  }

  /** Merges the tables' (create_time, sender) streams without loading whole rows. */
  private walkOrdered(tables: MessageTable[], range: Range, visit: (time: number, sender: bigint, table: MessageTable, localId: number, count: number) => void): void {
    const clause = this.rangeClause(range.begin, range.end)
    const streams = tables.map((table) => {
      const sql = `SELECT create_time AS t, real_sender_id AS s, min(local_id) AS lid, count(*) AS c` +
        ` FROM "${table.tableName}" ${clause.sql} GROUP BY create_time, real_sender_id ORDER BY t ASC, lid ASC`
      const iterator = this.ctx.reader(table.dbPath).prepare(sql).raw(true).iterate(...clause.params) as Iterator<SqlValue[]>
      return { table, iterator, current: iterator.next() }
    })
    while (true) {
      let chosen: (typeof streams)[number] | null = null
      let chosenTime = 0
      let chosenLocal = 0
      for (const stream of streams) {
        if (stream.current.done) continue
        const row = stream.current.value
        const time = Number(row[0] ?? 0)
        const local = Number(row[2] ?? 0)
        if (!chosen || time < chosenTime || (time === chosenTime && local < chosenLocal)) {
          chosen = stream
          chosenTime = time
          chosenLocal = local
        }
      }
      if (!chosen) break
      const row = chosen.current.value
      visit(Number(row[0] ?? 0), toBigInt(row[1]), chosen.table, Number(row[2] ?? 0), Number(row[3] ?? 0))
      chosen.current = chosen.iterator.next()
    }
  }

  private privateSummary(tables: MessageTable[], begin: number, end: number, owner: string): {
    total: number
    incoming: number
    outgoing: number
    replied: boolean
    firstIncoming: number
    firstReply: number
    latest: number
    anchorLocalId: number
    anchorCreateTime: number
  } {
    let total = 0
    let incoming = 0
    let outgoing = 0
    let firstIncoming = 0
    let firstReply = 0
    let latest = 0
    let anchorLocalId = 0
    let anchorCreateTime = 0
    let first = true
    this.walkOrdered(tables, { begin, end }, (time, sender, table, localId, count) => {
      if (first) {
        first = false
        anchorCreateTime = time
        anchorLocalId = localId
      }
      total += count
      latest = Math.max(latest, time)
      if (this.isOwner(table, sender, owner)) {
        outgoing += count
        if (firstIncoming > 0 && firstReply === 0 && time >= firstIncoming) firstReply = time
      } else {
        incoming += count
        if (firstIncoming === 0) firstIncoming = time
      }
    })
    return {
      total,
      incoming,
      outgoing,
      replied: incoming > 0 && outgoing > 0,
      firstIncoming,
      firstReply,
      latest,
      anchorLocalId,
      anchorCreateTime,
    }
  }

  private walkMentionRows(table: MessageTable, begin: number, end: number, visit: (row: { localId: number; time: number; sender: bigint; content: string; source: string }) => void): void {
    const clause = this.rangeClause(begin, end)
    const sql = `SELECT local_id, create_time, real_sender_id, message_content, WCDB_CT_message_content, source, WCDB_CT_source` +
      ` FROM "${table.tableName}" ${clause.sql ? `${clause.sql} AND` : 'WHERE'} (local_type & 4294967295) = 1`
    const rows = this.ctx.reader(table.dbPath).prepare(sql).iterate(...clause.params) as Iterable<Record<string, SqlValue>>
    for (const row of rows) {
      visit({
        localId: Number(row.local_id ?? 0),
        time: Number(row.create_time ?? 0),
        sender: toBigInt(row.real_sender_id),
        content: decompressText(row.message_content, row.WCDB_CT_message_content),
        source: decompressText(row.source, row.WCDB_CT_source),
      })
    }
  }

  private sourceMentions(source: string, owner: string): boolean {
    if (!owner) return false
    const match = /<atuserlist>([\s\S]*?)<\/atuserlist>/.exec(source)
    if (!match) return false
    return match[1].split(/[,;]/).map((name) => name.trim()).includes(owner)
  }
}
