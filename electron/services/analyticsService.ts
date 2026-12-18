import { privacyLocks } from './privacyLockService'
import { ConfigService } from './config'
import { wcdbService } from './wcdbService'
import { chatService } from './chatService'
import { extractAnalyticsText, topWordFrequency, tokenizeText, WordFrequencyItem } from './wordFrequency'
import { join } from 'path'
import { rm } from 'fs/promises'
import { app } from 'electron'
import { createHash } from 'crypto'

export interface ChatStatistics {
  totalMessages: number
  textMessages: number
  imageMessages: number
  voiceMessages: number
  videoMessages: number
  emojiMessages: number
  otherMessages: number
  sentMessages: number
  receivedMessages: number
  firstMessageTime: number | null
  lastMessageTime: number | null
  activeDays: number
  messageTypeCounts: Record<number, number>
}

export interface TimeDistribution {
  hourlyDistribution: Record<number, number>
  weekdayDistribution: Record<number, number>
  monthlyDistribution: Record<string, number>
}

export interface SelfSentDailyDistribution {
  unit: 'day'
  dailyDistribution: Record<string, number>
  totalMessages: number
  firstMessageTime: number | null
  lastMessageTime: number | null
  beginTimestamp: number
  endTimestamp: number
}

export interface ContactRanking {
  username: string
  displayName: string
  avatarUrl?: string
  wechatId?: string
  messageCount: number
  sentCount: number
  receivedCount: number
  lastMessageTime: number | null
}

export interface DailyActivity {
  daily: Record<string, number>
  sentDaily: Record<string, number>
}

export interface WordFrequencyResult {
  items: WordFrequencyItem[]
  scannedMessages: number
  textMessages: number
}

class AnalyticsService {
  private configService: ConfigService
  private fallbackAggregateCache: { key: string; data: any; updatedAt: number } | null = null
  private aggregateCache: { key: string; data: any; updatedAt: number } | null = null
  private selfSentDailyCache: { key: string; data: SelfSentDailyDistribution; updatedAt: number } | null = null
  private dailyActivityCache: { key: string; data: DailyActivity; updatedAt: number } | null = null
  private wordFrequencyCache: { key: string; data: WordFrequencyResult; updatedAt: number } | null = null
  private cursorAggregate: { key: string; promise: ReturnType<AnalyticsService['computeAggregateByCursor']>; completedAt: number } | null = null
  private aggregatePromise: { key: string; promise: Promise<{ success: boolean; data?: any; source?: string; error?: string }> } | null = null

  constructor() {
    this.configService = new ConfigService()
  }

  private normalizeUsername(username: string): string {
    return username.trim().toLowerCase()
  }

  private normalizeExcludedUsernames(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    const normalized = value
      .map((item) => typeof item === 'string' ? item.trim().toLowerCase() : '')
      .filter((item) => item.length > 0)
    return Array.from(new Set(normalized))
  }

  private getExcludedUsernamesList(): string[] {
    return this.normalizeExcludedUsernames(this.configService.get('analyticsExcludedUsernames'))
  }

  private getExcludedUsernamesSet(): Set<string> {
    // v1.3.5 锁定：锁定的聊天始终不参与分析，但不写进用户自己维护的排除名单。
    return new Set([...this.getExcludedUsernamesList(), ...privacyLocks().lockedSessionIds()])
  }

  private async getAliasMap(usernames: string[]): Promise<Record<string, string>> {
    const map: Record<string, string> = {}
    if (usernames.length === 0) return map

    const result = await wcdbService.getContactAliasMap(usernames)
    if (!result.success || !result.map) return map
    for (const [username, alias] of Object.entries(result.map)) {
      if (username && alias) map[username] = alias
    }

    return map
  }

  private cleanAccountDirName(name: string): string {
    const trimmed = name.trim()
    if (!trimmed) return trimmed
    if (trimmed.toLowerCase().startsWith('wxid_')) {
      const match = trimmed.match(/^(wxid_[^_]+)/i)
      if (match) return match[1]
      return trimmed
    }

    const suffixMatch = trimmed.match(/^(.+)_([a-zA-Z0-9]{4})$/)
    const cleaned = suffixMatch ? suffixMatch[1] : trimmed
    
    return cleaned
  }

  private buildIdentityKeys(raw: string): string[] {
    const value = String(raw || '').trim()
    if (!value) return []
    const lowerRaw = value.toLowerCase()
    const cleaned = this.cleanAccountDirName(value).toLowerCase()
    if (cleaned && cleaned !== lowerRaw) {
      return [cleaned, lowerRaw]
    }
    return [lowerRaw]
  }

  private isPrivateSession(username: string, cleanedWxid: string): boolean {
    if (!username) return false
    if (username.toLowerCase() === cleanedWxid.toLowerCase()) return false
    if (username.includes('@chatroom')) return false
    if (username === 'filehelper') return false
    if (username.startsWith('gh_')) return false

    if (username.toLowerCase() === 'weixin') return false

    const excludeList = [
      'qqmail', 'fmessage', 'medianote', 'floatbottle',
      'newsapp', 'brandsessionholder', 'brandservicesessionholder',
      'notifymessage', 'opencustomerservicemsg', 'notification_messages',
      'userexperience_alarm', 'helper_folders', 'placeholder_foldgroup',
      '@helper_folders', '@placeholder_foldgroup'
    ]

    for (const prefix of excludeList) {
      if (username.startsWith(prefix) || username === prefix) return false
    }

    if (username.includes('@kefu.openim') || username.includes('@openim')) return false
    if (username.includes('service_')) return false

    return true
  }

  private isAnalyticsSession(username: string, cleanedWxid: string, includeGroupChats: boolean): boolean {
    if (!includeGroupChats) return this.isPrivateSession(username, cleanedWxid)
    const normalized = String(username || '').trim()
    if (!normalized || normalized.toLowerCase() === cleanedWxid.toLowerCase()) return false
    if (normalized.toLowerCase().endsWith('@chatroom')) return true
    return this.isPrivateSession(normalized, cleanedWxid)
  }

  private async ensureConnected(): Promise<{ success: boolean; cleanedWxid?: string; error?: string }> {
    const wxid = this.configService.get('myWxid')
    const dbPath = this.configService.get('dbPath')
    const decryptKey = this.configService.get('decryptKey')

    if (!wxid) return { success: false, error: '未配置微信ID' }
    if (!dbPath) return { success: false, error: '未配置数据库路径' }
    if (!decryptKey) return { success: false, error: '未配置解密密钥' }

    const accountDir = this.configService.getAccountDir(dbPath, wxid)
    if (!accountDir) return { success: false, error: '未找到账号目录' }

    const ok = await wcdbService.open(accountDir, decryptKey)
    if (!ok) return { success: false, error: 'WCDB 打开失败' }

    const cleanedWxid = this.cleanAccountDirName(wxid)

    return { success: true, cleanedWxid }
  }

  private async getPrivateSessions(
    cleanedWxid: string,
    excludedUsernames?: Set<string>,
    includeGroupChats = false,
  ): Promise<{ usernames: string[]; numericIds: string[]; revision: string }> {
    // Include table-backed history whose conversation was removed from WeChat's inventory.
    const sessionResult = await chatService.getSessions()
    if (!sessionResult.success || !sessionResult.sessions) {
      return { usernames: [], numericIds: [], revision: 'empty' }
    }
    const rows = sessionResult.sessions as Record<string, any>[]
    const excluded = excludedUsernames ?? this.getExcludedUsernamesSet()

    const sample = rows[0]
    void sample

    const sessions = rows.map((row) => {
      const username = row.username || row.user_name || row.userName || ''
      const idValue =
        row.id ??
        row.session_id ??
        row.sessionId ??
        row.sid ??
        row.local_id ??
        row.user_id ??
        row.userId ??
        row.chatroom_id ??
        row.chatroomId ??
        null
      const lastTimestamp = Number(
        row.last_timestamp ?? row.lastTimestamp ?? row.last_msg_time ?? row.lastMsgTime ?? row.sort_timestamp ?? row.sortTimestamp ?? 0,
      ) || 0
      const messageCount = Number(
        row.message_count ?? row.messageCount ?? row.messageCountHint ?? row.msg_count ?? row.msgCount ?? row.total_count ?? row.totalCount ?? 0,
      ) || 0
      return { username, idValue, lastTimestamp, messageCount }
    })
    const usernames = sessions.map((s) => s.username)
    const privateSessions = sessions.filter((s) => {
      if (!this.isAnalyticsSession(s.username, cleanedWxid, includeGroupChats)) return false
      // v1.3.5 锁定：无论调用方传什么排除名单（词云故意不用用户的排除名单），锁定的聊天都不参与分析。
      if (privacyLocks().isSessionLocked(s.username)) return false
      if (excluded.size === 0) return true
      return !excluded.has(this.normalizeUsername(s.username))
    })
    const privateUsernames = privateSessions.map((s) => s.username)
    const numericIds = privateSessions
      .map((s) => s.idValue)
      .filter((id) => typeof id === 'number' || (typeof id === 'string' && /^\d+$/.test(id)))
      .map((id) => String(id))
    const revision = createHash('sha1')
      .update(privateSessions
        .map((session) => `${String(session.username)}:${session.lastTimestamp}:${session.messageCount}`)
        .sort()
        .join('|'))
      .digest('hex')
      .slice(0, 12)
    return { usernames: privateUsernames, numericIds, revision }
  }

  private async iterateSessionMessages(
    sessionId: string,
    onRow: (row: Record<string, any>) => void,
    beginTimestamp = 0,
    endTimestamp = 0,
    shouldStop: () => boolean = () => false,
    projection: 'activity' | 'words' = 'activity',
  ): Promise<void> {
    const account = this.accountScope()
    const cursorResult = await wcdbService.openMessageCursor(sessionId, 500, true, beginTimestamp, endTimestamp)
    if (!cursorResult.success || !cursorResult.cursor) {
      // Native -3 also covers synchronized conversations without a local Msg table.
      // Match the Reader's empty-history check: never hide a missing store or an
      // unknown/failed count, and never trust a stale session-list count hint.
      if (cursorResult.errorCode === -3) {
        if (account !== this.accountScope()) throw new Error('分析期间账号已切换')
        const databases = await wcdbService.listMessageDbs()
        if (databases.success && databases.data?.some(path => String(path || '').trim())) {
          const counted = await wcdbService.getSessionMessageCounts([sessionId])
          if (account !== this.accountScope()) throw new Error('分析期间账号已切换')
          if (counted.success && Object.prototype.hasOwnProperty.call(counted.counts || {}, sessionId) &&
              counted.counts![sessionId] === 0) return
        }
      }
      throw new Error(cursorResult.error || '无法读取分析消息游标')
    }

    try {
      let hasMore = true
      let batchCount = 0
      while (hasMore && !shouldStop()) {
        if (account !== this.accountScope()) throw new Error('分析期间账号已切换')
        const batch = await wcdbService.fetchMessageBatch(cursorResult.cursor, projection)
        if (account !== this.accountScope()) throw new Error('分析期间账号已切换')
        if (!batch.success || !Array.isArray(batch.rows)) throw new Error(batch.error || '分析消息分页读取失败')
        for (const row of batch.rows) {
          if (shouldStop()) break
          onRow(row)
        }
        hasMore = batch.hasMore === true

        // 每处理完一个批次，如果已经处理了较多数据，暂时让出执行权
        batchCount++
        if (batchCount % 10 === 0) {
          await new Promise(resolve => setImmediate(resolve))
        }
      }
    } finally {
      await wcdbService.closeMessageCursor(cursorResult.cursor)
    }
  }

  private getRowCreateTime(row: Record<string, any>): number {
    const raw = row.create_time ?? row.createTime ?? row.create_time_ms ?? '0'
    const parsed = parseInt(String(raw), 10)
    if (!Number.isFinite(parsed) || parsed <= 0) return 0
    return parsed > 1e12 ? Math.floor(parsed / 1000) : parsed
  }

  private isRowSentByMe(row: Record<string, any>, cleanedWxid: string): boolean {
    const isSendRaw = row.computed_is_send ?? row.is_send ?? row.isSend ?? row.WCDB_CT_is_send
    const normalized = String(isSendRaw).trim().toLowerCase()
    let isSend = isSendRaw === 1 || isSendRaw === true || normalized === '1' || normalized === 'true'

    const senderUsername = row.sender_username || row.senderUsername || row.sender || row.WCDB_CT_sender_username
    if (senderUsername && cleanedWxid) {
      const senderKeys = this.buildIdentityKeys(String(senderUsername))
      const selfKeys = this.buildIdentityKeys(cleanedWxid)
      const selfMatched = senderKeys.some(senderKey =>
        selfKeys.some(selfKey =>
          senderKey === selfKey ||
          senderKey.startsWith(`${selfKey}_`) ||
          selfKey.startsWith(`${senderKey}_`)
        )
      )
      if (selfMatched) isSend = true
    }

    return isSend
  }

  private sortDailyDistribution(daily: Record<string, number>): Record<string, number> {
    const sorted: Record<string, number> = {}
    for (const key of Object.keys(daily).sort()) {
      sorted[key] = daily[key]
    }
    return sorted
  }

  private completeDailyDistribution(
    daily: Record<string, number>,
    firstTimestamp: number,
    lastTimestamp: number
  ): Record<string, number> {
    if (!firstTimestamp || !lastTimestamp || lastTimestamp < firstTimestamp) {
      return this.sortDailyDistribution(daily)
    }

    const start = new Date(firstTimestamp * 1000)
    const end = new Date(lastTimestamp * 1000)
    start.setHours(0, 0, 0, 0)
    end.setHours(0, 0, 0, 0)

    const roughDays = Math.floor((end.getTime() - start.getTime()) / 86400000) + 1
    if (roughDays <= 0 || roughDays > 5000) {
      return this.sortDailyDistribution(daily)
    }

    const completed: Record<string, number> = {}
    const cursor = new Date(start)
    while (cursor.getTime() <= end.getTime()) {
      const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`
      completed[key] = daily[key] || 0
      cursor.setDate(cursor.getDate() + 1)
    }

    return completed
  }

  private setProgress(window: any, status: string, progress: number) {
    if (window && !window.isDestroyed()) {
      window.webContents.send('analytics:progress', { status, progress })
    }
  }

  private accountScope(): string {
    return JSON.stringify([this.configService.get('dbPath'), this.configService.get('myWxid')])
  }

  private buildAggregateCacheKey(sessionIds: string[], beginTimestamp: number, endTimestamp: number, revision = ''): string {
    if (sessionIds.length === 0) {
      return `${this.accountScope()}-${beginTimestamp}-${endTimestamp}-0-empty-${revision}`
    }
    const normalized = Array.from(new Set(sessionIds.map((id) => String(id)))).sort()
    const hash = createHash('sha1').update(normalized.join('|')).digest('hex').slice(0, 12)
    return `${this.accountScope()}-${beginTimestamp}-${endTimestamp}-${normalized.length}-${hash}-${revision}`
  }

  private getCursorAggregate(sessionIds: string[], beginTimestamp = 0, endTimestamp = 0, revision = '') {
    const key = this.buildAggregateCacheKey(sessionIds, beginTimestamp, endTimestamp, revision)
    const cached = this.cursorAggregate
    if (cached?.key === key && (!cached.completedAt || Date.now() - cached.completedAt < 5 * 60 * 1000)) return cached.promise
    const entry = {
      key, completedAt: 0,
      promise: this.computeAggregateByCursor(sessionIds, beginTimestamp, endTimestamp).then(data => {
        entry.completedAt = Date.now()
        return data
      }).catch(error => {
        if (this.cursorAggregate === entry) this.cursorAggregate = null
        throw error
      }),
    }
    this.cursorAggregate = entry
    return entry.promise
  }

  private async computeAggregateByCursor(sessionIds: string[], beginTimestamp = 0, endTimestamp = 0) {
    const account = this.accountScope()
    const cleanedWxid = this.configService.getMyWxidCleaned() || ''

    const aggregate = {
      total: 0,
      sent: 0,
      received: 0,
      firstTime: 0,
      lastTime: 0,
      typeCounts: {} as Record<number, number>,
      hourly: {} as Record<number, number>,
      weekday: {} as Record<number, number>,
      daily: {} as Record<string, number>,
      sentDaily: {} as Record<string, number>,
      firstSentTime: 0,
      lastSentTime: 0,
      monthly: {} as Record<string, number>,
      sessions: {} as Record<string, { total: number; sent: number; received: number; lastTime: number }>,
      idMap: {}
    }

    for (const sessionId of sessionIds) {
      if (account !== this.accountScope()) throw new Error('分析期间账号已切换')
      const sessionStat = { total: 0, sent: 0, received: 0, lastTime: 0 }
      await this.iterateSessionMessages(sessionId, (row) => {
        const createTime = this.getRowCreateTime(row)
        if (!createTime) return
        if (beginTimestamp > 0 && createTime < beginTimestamp) return
        if (endTimestamp > 0 && createTime > endTimestamp) return

        const localType = parseInt(row.local_type || row.type || '1', 10)
        const isSend = this.isRowSentByMe(row, cleanedWxid)

        aggregate.total += 1
        sessionStat.total += 1

        aggregate.typeCounts[localType] = (aggregate.typeCounts[localType] || 0) + 1

        if (isSend) {
          aggregate.sent += 1
          sessionStat.sent += 1
          if (!aggregate.firstSentTime || createTime < aggregate.firstSentTime) aggregate.firstSentTime = createTime
          if (createTime > aggregate.lastSentTime) aggregate.lastSentTime = createTime
        } else {
          aggregate.received += 1
          sessionStat.received += 1
        }

        if (aggregate.firstTime === 0 || createTime < aggregate.firstTime) {
          aggregate.firstTime = createTime
        }
        if (createTime > aggregate.lastTime) {
          aggregate.lastTime = createTime
        }
        if (createTime > sessionStat.lastTime) {
          sessionStat.lastTime = createTime
        }

        const date = new Date(createTime * 1000)
        const hour = date.getHours()
        const weekday = date.getDay()
        const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
        const dayKey = `${monthKey}-${String(date.getDate()).padStart(2, '0')}`

        aggregate.hourly[hour] = (aggregate.hourly[hour] || 0) + 1
        aggregate.weekday[weekday] = (aggregate.weekday[weekday] || 0) + 1
        aggregate.monthly[monthKey] = (aggregate.monthly[monthKey] || 0) + 1
        aggregate.daily[dayKey] = (aggregate.daily[dayKey] || 0) + 1
        if (isSend) {
          aggregate.sentDaily[dayKey] = (aggregate.sentDaily[dayKey] || 0) + 1
        }
      }, beginTimestamp, endTimestamp)

      if (sessionStat.total > 0) {
        aggregate.sessions[sessionId] = sessionStat
      }
    }

    if (account !== this.accountScope()) throw new Error('分析期间账号已切换')
    return aggregate
  }

  private async getAggregateWithFallback(
    sessionIds: string[],
    beginTimestamp = 0,
    endTimestamp = 0,
    window?: any,
    force = false,
    cacheScope = '',
  ): Promise<{ success: boolean; data?: any; source?: string; error?: string }> {
    const cacheKey = `${cacheScope}|${this.buildAggregateCacheKey(sessionIds, beginTimestamp, endTimestamp)}`

    if (force) {
      if (this.aggregateCache) this.aggregateCache = null
      if (this.fallbackAggregateCache) this.fallbackAggregateCache = null
    }

    if (!force && this.aggregateCache && this.aggregateCache.key === cacheKey) {
      if (Date.now() - this.aggregateCache.updatedAt < 5 * 60 * 1000) {
        return { success: true, data: this.aggregateCache.data, source: 'cache' }
      }
    }

    if (this.aggregatePromise && this.aggregatePromise.key === cacheKey) {
      return this.aggregatePromise.promise
    }

    const promise = (async () => {
      const result = await wcdbService.getAggregateStats(sessionIds, beginTimestamp, endTimestamp)
      if (result.success && result.data && result.data.total > 0) {
        this.aggregateCache = { key: cacheKey, data: result.data, updatedAt: Date.now() }
        return { success: true, data: result.data, source: 'dll' }
      }

      if (this.fallbackAggregateCache && this.fallbackAggregateCache.key === cacheKey) {
        if (Date.now() - this.fallbackAggregateCache.updatedAt < 5 * 60 * 1000) {
          return { success: true, data: this.fallbackAggregateCache.data, source: 'cursor-cache' }
        }
      }

      if (window) {
        this.setProgress(window, '原生聚合为0，使用游标统计...', 45)
      }

      const data = await this.getCursorAggregate(sessionIds, beginTimestamp, endTimestamp, cacheScope)
      this.fallbackAggregateCache = { key: cacheKey, data, updatedAt: Date.now() }
      this.aggregateCache = { key: cacheKey, data, updatedAt: Date.now() }
      return { success: true, data, source: 'cursor' }
    })()

    this.aggregatePromise = { key: cacheKey, promise }
    try {
      const result = await promise
      return result
    } finally {
      if (this.aggregatePromise && this.aggregatePromise.key === cacheKey) {
        this.aggregatePromise = null
      }
    }
  }

  private getCacheFilePath(): string {
    return join(this.configService.get('cachePath'), 'analytics_cache.json')
  }

  private normalizeAggregateSessions(
    sessions: Record<string, any> | undefined,
    idMap: Record<string, string> | undefined
  ): Record<string, any> {
    if (!sessions) return {}
    if (!idMap) return sessions
    const keys = Object.keys(sessions)
    if (keys.length === 0) return sessions
    const numericKeys = keys.every((k) => /^\d+$/.test(k))
    if (!numericKeys) return sessions
    const remapped: Record<string, any> = {}
    for (const [id, stat] of Object.entries(sessions)) {
      const username = idMap[id] || id
      remapped[username] = stat
    }
    return remapped
  }

  private async logAggregateDiagnostics(sessionIds: string[]): Promise<void> {
    const samples = sessionIds.slice(0, 5)
    const results = await Promise.all(samples.map(async (sessionId) => {
      const countResult = await wcdbService.getMessageCount(sessionId)
      return { sessionId, success: countResult.success, count: countResult.count, error: countResult.error }
    }))
    void results
  }

  async getExcludedUsernames(): Promise<{ success: boolean; data?: string[]; error?: string }> {
    try {
      return { success: true, data: this.getExcludedUsernamesList() }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async setExcludedUsernames(usernames: string[]): Promise<{ success: boolean; data?: string[]; error?: string }> {
    try {
      const normalized = this.normalizeExcludedUsernames(usernames)
      this.configService.set('analyticsExcludedUsernames', normalized)
      await this.clearCache()
      return { success: true, data: normalized }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async getExcludeCandidates(includeGroupChats = false): Promise<{ success: boolean; data?: Array<{ username: string; displayName: string; avatarUrl?: string; wechatId?: string }>; error?: string }> {
    try {
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      const excluded = this.getExcludedUsernamesSet()
      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid, new Set(), includeGroupChats)

      const usernames = new Set<string>(sessionInfo.usernames)
      for (const name of excluded) usernames.add(name)

      if (usernames.size === 0) {
        return { success: true, data: [] }
      }

      const usernameList = Array.from(usernames)
      const [displayNames, avatarUrls, aliasMap] = await Promise.all([
        wcdbService.getDisplayNames(usernameList),
        wcdbService.getAvatarUrls(usernameList),
        this.getAliasMap(usernameList)
      ])

      const entries = usernameList.map((username) => {
        const displayName = displayNames.success && displayNames.map
          ? (displayNames.map[username] || username)
          : username
        const avatarUrl = avatarUrls.success && avatarUrls.map
          ? avatarUrls.map[username]
          : undefined
        const alias = aliasMap[username]
        const wechatId = alias || (!username.startsWith('wxid_') ? username : '')
        return { username, displayName, avatarUrl, wechatId }
      })

      return { success: true, data: entries }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async getOverallStatistics(force = false): Promise<{ success: boolean; data?: ChatStatistics; error?: string }> {
    try {
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid, undefined, true)
      if (sessionInfo.usernames.length === 0) {
        return { success: false, error: '未找到消息会话' }
      }

      const { BrowserWindow } = require('electron')
      const win = BrowserWindow.getAllWindows()[0]
      this.setProgress(win, '正在执行原生数据聚合...', 30)

      if (force) {
        this.cursorAggregate = null
        this.selfSentDailyCache = null
        this.dailyActivityCache = null
      }
      const result = await this.getAggregateWithFallback(sessionInfo.usernames, 0, 0, win, force, `global:${sessionInfo.revision}`)

      if (!result.success || !result.data) {
        return { success: false, error: result.error || '聚合统计失败' }
      }

      this.setProgress(win, '同步分析结果...', 90)
      const d = result.data
      if (d.total === 0 && sessionInfo.usernames.length > 0) {
        await this.logAggregateDiagnostics(sessionInfo.usernames)
      }

      const textTypes = [1, 244813135921]
      let textMessages = 0
      for (const t of textTypes) textMessages += (d.typeCounts[t] || 0)
      const imageMessages = d.typeCounts[3] || 0
      const voiceMessages = d.typeCounts[34] || 0
      const videoMessages = d.typeCounts[43] || 0
      const emojiMessages = d.typeCounts[47] || 0
      const otherMessages = d.total - textMessages - imageMessages - voiceMessages - videoMessages - emojiMessages

      // Native aggregation does not consistently return daily details. Calculate
      // this metric from the cursor rather than displaying a fabricated estimate.
      const activeDays = d.daily && typeof d.daily === 'object'
        ? Object.keys(d.daily).length
        : Object.keys((await this.getCursorAggregate(sessionInfo.usernames, 0, 0, `global:${sessionInfo.revision}`)).daily).length

      return {
        success: true,
        data: {
          totalMessages: d.total,
          textMessages,
          imageMessages,
          voiceMessages,
          videoMessages,
          emojiMessages,
          otherMessages: Math.max(0, otherMessages),
          sentMessages: d.sent,
          receivedMessages: d.received,
          firstMessageTime: d.firstTime || null,
          lastMessageTime: d.lastTime || null,
          activeDays,
          messageTypeCounts: d.typeCounts
        }
      }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async getContactRankings(
    limit: number = 20,
    beginTimestamp: number = 0,
    endTimestamp: number = 0,
    options?: { includeGroupChats?: boolean },
  ): Promise<{ success: boolean; data?: ContactRanking[]; error?: string }> {
    try {
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      const includeGroupChats = options?.includeGroupChats === true
      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid, undefined, includeGroupChats)
      if (sessionInfo.usernames.length === 0) {
        return { success: false, error: '未找到消息会话' }
      }

      // 全时段排行与「总体统计」用的是同一份逐会话聚合：每个会话的数字不受集合里其它会话影响，
      // 所以直接复用总体统计刚算好（或正在算）的全量聚合，再筛出本次要的会话，
      // 首次进入分析页时少跑一整遍聚合。带时间范围的排行仍单独计算。
      const reuseGlobal = beginTimestamp === 0 && endTimestamp === 0
      const globalInfo = reuseGlobal ? await this.getPrivateSessions(conn.cleanedWxid, undefined, true) : null
      const result = globalInfo && globalInfo.usernames.length > 0
        ? await this.getAggregateWithFallback(globalInfo.usernames, 0, 0, undefined, false, `global:${globalInfo.revision}`)
        : await this.getAggregateWithFallback(
          sessionInfo.usernames,
          beginTimestamp,
          endTimestamp,
          undefined,
          false,
          `${includeGroupChats ? 'rankings:with-groups' : 'rankings:private-only'}:${sessionInfo.revision}`,
        )
      if (!result.success || !result.data) {
        return { success: false, error: result.error || '聚合统计失败' }
      }

      const d = result.data
      const wanted = new Set(sessionInfo.usernames)
      const sessions = Object.fromEntries(Object.entries(this.normalizeAggregateSessions(d.sessions, d.idMap))
        .filter(([username]) => wanted.has(username)))
      const usernames = Object.keys(sessions)
      // 头像走与聊天模块一致的本地化链路（head_image.db → 磁盘缓存 → weport-media://），
      // 保证排行榜头像即时显示而非回退 CDN
      const [displayNames, aliasMap, enriched] = await Promise.all([
        wcdbService.getDisplayNames(usernames),
        this.getAliasMap(usernames),
        chatService.enrichSessionsContactInfo(usernames, { skipDisplayName: true }).catch(() => null),
      ])
      // enrichSessionsContactInfo already performs the head-image/CDN lookup.
      // Only fall back for the rare usernames it could not resolve, instead of
      // issuing a second avatar query for the entire ranking.
      const missingAvatarUsernames = usernames.filter((username) => !enriched?.success || !enriched.contacts?.[username]?.avatarUrl)
      const avatarUrls = missingAvatarUsernames.length > 0
        ? await wcdbService.getAvatarUrls(missingAvatarUsernames)
        : { success: true, map: {} as Record<string, string> }

      const rankings: ContactRanking[] = usernames
        .map((username) => {
          const stat = sessions[username]
          const displayName = displayNames.success && displayNames.map
            ? (displayNames.map[username] || username)
            : username
          const enrichedAvatar = enriched?.success ? enriched.contacts?.[username]?.avatarUrl : undefined
          const avatarUrl = enrichedAvatar || (avatarUrls.success && avatarUrls.map
            ? avatarUrls.map[username]
            : undefined)
          const alias = aliasMap[username] || ''
          const wechatId = alias || (!username.startsWith('wxid_') ? username : '')
          return {
            username,
            displayName,
            avatarUrl,
            wechatId,
            messageCount: stat.total,
            sentCount: stat.sent,
            receivedCount: stat.received,
            lastMessageTime: stat.lastTime || null
          }
        })
        .sort((a, b) => b.messageCount - a.messageCount || a.username.localeCompare(b.username))
        .slice(0, limit)

      return { success: true, data: rankings }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async getTimeDistribution(force = false): Promise<{ success: boolean; data?: TimeDistribution; error?: string }> {
    try {
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid, undefined, true)
      if (sessionInfo.usernames.length === 0) {
        return { success: false, error: '未找到消息会话' }
      }

      const result = await this.getAggregateWithFallback(sessionInfo.usernames, 0, 0, undefined, force, `global:${sessionInfo.revision}`)
      if (!result.success || !result.data) {
        return { success: false, error: result.error || '聚合统计失败' }
      }

      const d = result.data

      // API contract: 0=周日, 1=周一...6=周六, matching Date#getDay and the chart.
      const weekdayDistribution: Record<number, number> = {}
      for (const [w, count] of Object.entries(d.weekday)) {
        const weekday = parseInt(w, 10)
        if (weekday >= 0 && weekday <= 6) weekdayDistribution[weekday] = count as number
      }

      // 补全 24 小时
      const hourlyDistribution: Record<number, number> = {}
      for (let i = 0; i < 24; i++) {
        hourlyDistribution[i] = d.hourly[i] || 0
      }

      return {
        success: true,
        data: {
          hourlyDistribution,
          weekdayDistribution,
          monthlyDistribution: d.monthly
        }
      }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async getSelfSentDailyDistribution(
    beginTimestamp: number = 0,
    endTimestamp: number = 0,
    force = false
  ): Promise<{ success: boolean; data?: SelfSentDailyDistribution; error?: string }> {
    try {
      const account = this.accountScope()
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid, undefined, true)
      if (account !== this.accountScope()) throw new Error('分析期间账号已切换')
      if (sessionInfo.usernames.length === 0) {
        return { success: false, error: '未找到消息会话' }
      }

      const cacheKey = `self-sent-daily-${this.buildAggregateCacheKey(sessionInfo.usernames, beginTimestamp, endTimestamp, sessionInfo.revision)}`
      if (force) { this.selfSentDailyCache = null; this.cursorAggregate = null }

      if (!force && this.selfSentDailyCache && this.selfSentDailyCache.key === cacheKey) {
        if (Date.now() - this.selfSentDailyCache.updatedAt < 5 * 60 * 1000) {
          return { success: true, data: this.selfSentDailyCache.data }
        }
      }

      const activity = await this.getCursorAggregate(sessionInfo.usernames, beginTimestamp, endTimestamp, `global:${sessionInfo.revision}`)
      const data: SelfSentDailyDistribution = {
        unit: 'day',
        dailyDistribution: this.completeDailyDistribution(activity.sentDaily, activity.firstSentTime, activity.lastSentTime),
        totalMessages: activity.sent,
        firstMessageTime: activity.firstSentTime || null,
        lastMessageTime: activity.lastSentTime || null,
        beginTimestamp,
        endTimestamp,
      }
      this.selfSentDailyCache = { key: cacheKey, data, updatedAt: Date.now() }
      return { success: true, data }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  /**
   * 每日活跃度（日历热力图数据源）。
   * 原生 DLL 聚合不保证带 daily 明细，缺失时退化为游标全量扫描（结果缓存 5 分钟）。
   */
  async getDailyActivity(force = false): Promise<{ success: boolean; data?: DailyActivity; error?: string }> {
    try {
      const account = this.accountScope()
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid, undefined, true)
      if (account !== this.accountScope()) throw new Error('分析期间账号已切换')
      if (sessionInfo.usernames.length === 0) {
        return { success: false, error: '未找到消息会话' }
      }

      const cacheKey = `daily-activity-${this.buildAggregateCacheKey(sessionInfo.usernames, 0, 0, sessionInfo.revision)}`
      if (force) { this.dailyActivityCache = null; this.cursorAggregate = null }

      if (!force && this.dailyActivityCache && this.dailyActivityCache.key === cacheKey) {
        if (Date.now() - this.dailyActivityCache.updatedAt < 5 * 60 * 1000) {
          return { success: true, data: this.dailyActivityCache.data }
        }
      }

      const result = await this.getAggregateWithFallback(sessionInfo.usernames, 0, 0, undefined, force, `global:${sessionInfo.revision}`)
      const d = result.data
      if (
        result.success &&
        d &&
        typeof d.daily === 'object' &&
        d.daily !== null &&
        Object.keys(d.daily).length > 0
      ) {
        const data: DailyActivity = {
          daily: this.sortDailyDistribution(d.daily),
          sentDaily: this.sortDailyDistribution(d.sentDaily || {}),
        }
        this.dailyActivityCache = { key: cacheKey, data, updatedAt: Date.now() }
        return { success: true, data }
      }

      // 原生聚合不提供每日明细 → 游标扫描（复用 computeAggregateByCursor 的口径）
      const computed = await this.getCursorAggregate(sessionInfo.usernames, 0, 0, `global:${sessionInfo.revision}`)
      const data: DailyActivity = {
        daily: this.sortDailyDistribution(computed.daily),
        sentDaily: this.sortDailyDistribution(computed.sentDaily),
      }
      this.dailyActivityCache = { key: cacheKey, data, updatedAt: Date.now() }
      return { success: true, data }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  /**
   * 全局高频词云。游标扫描**用户本人发送**的文本消息，覆盖私聊+群聊，**不应用排除名单过滤**，
   * 抽样上限 15 万条（达上限即停，scannedMessages 标记实际扫描量）。结果缓存 10 分钟。
   */
  async getWordFrequency(limit = 60, force = false): Promise<{ success: boolean; data?: WordFrequencyResult; error?: string }> {
    try {
      const account = this.accountScope()
      const conn = await this.ensureConnected()
      if (!conn.success || !conn.cleanedWxid) return { success: false, error: conn.error }

      // 覆盖私聊+群聊，且不应用统计排除名单（no filtering），满足产品需求：统计用户输入的所有文本
      const sessionInfo = await this.getPrivateSessions(conn.cleanedWxid, new Set(), true)
      if (account !== this.accountScope()) throw new Error('分析期间账号已切换')
      if (sessionInfo.usernames.length === 0) {
        return { success: false, error: '未找到消息会话' }
      }

      const cacheKey = `word-freq-all-${this.buildAggregateCacheKey(sessionInfo.usernames, 0, 0, sessionInfo.revision)}-${limit}`
      if (force) this.wordFrequencyCache = null

      if (!force && this.wordFrequencyCache && this.wordFrequencyCache.key === cacheKey) {
        if (Date.now() - this.wordFrequencyCache.updatedAt < 10 * 60 * 1000) {
          return { success: true, data: this.wordFrequencyCache.data }
        }
      }

      const MAX_SCANNED = 150000
      const textTypes = new Set([1, 244813135921])
      const counts = new Map<string, number>()
      let scannedMessages = 0
      let textMessages = 0

      for (const sessionId of sessionInfo.usernames) {
        if (scannedMessages >= MAX_SCANNED) break
        if (account !== this.accountScope()) throw new Error('分析期间账号已切换')
        await this.iterateSessionMessages(sessionId, (row) => {
          if (scannedMessages >= MAX_SCANNED) return
          // 仅统计用户本人发送的文本（“用户输入的所有消息”）
          if (!this.isRowSentByMe(row, conn.cleanedWxid!)) return
          const localType = parseInt(row.local_type || row.type || '0', 10)
          if (!textTypes.has(localType)) return
          scannedMessages += 1

          const content = extractAnalyticsText(row)
          if (!content) return
          textMessages += 1
          for (const token of tokenizeText(content)) {
            counts.set(token, (counts.get(token) || 0) + 1)
          }
        }, 0, 0, () => scannedMessages >= MAX_SCANNED, 'words')
      }

      if (account !== this.accountScope()) throw new Error('分析期间账号已切换')
      const data: WordFrequencyResult = {
        items: topWordFrequency(counts, limit),
        scannedMessages,
        textMessages,
      }
      this.wordFrequencyCache = { key: cacheKey, data, updatedAt: Date.now() }
      return { success: true, data }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  async clearCache(): Promise<{ success: boolean; error?: string }> {
    this.cursorAggregate = null
    this.aggregateCache = null
    this.fallbackAggregateCache = null
    this.selfSentDailyCache = null
    this.dailyActivityCache = null
    this.wordFrequencyCache = null
    this.aggregatePromise = null
    try {
      await rm(this.getCacheFilePath(), { force: true })
      return { success: true }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }
}

export const analyticsService = new AnalyticsService()
