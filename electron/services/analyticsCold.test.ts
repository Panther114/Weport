import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Module from 'node:module'

const fixture = vi.hoisted(() => {
  const rowsBySession: Record<string, Record<string, any>[]> = {
    alice: [
      { local_type: 1, create_time: 1710000000, computed_is_send: 1, content: 'synthetic alpha' },
      { local_type: 3, create_time: 1710003600, computed_is_send: 0 },
      { local_type: 1, create_time: 1710086400, computed_is_send: 1, content: 'synthetic beta' },
      { local_type: 34, create_time: 1709913600, computed_is_send: 0 },
    ],
    bob: [
      { local_type: 1, create_time: 1710172800, is_send: 0 },
      { local_type: 34, create_time: 1710259200, is_send: 1 },
      { local_type: 1, create_time: 1710345600, computed_is_send: 1 },
      { local_type: 43, create_time: 1710432000, is_send: 0 },
      { local_type: 47, create_time: 1710518400, is_send: 0 },
    ],
    carol: [
      { local_type: 47, create_time: 1710691200, computed_is_send: 0 },
      { local_type: 1, create_time: 1710777600, computed_is_send: 1 },
    ],
    'team@chatroom': [
      { local_type: 1, create_time: 1710604800, computed_is_send: 0, sender_username: 'alice' },
      { local_type: 1, create_time: 1710680000, computed_is_send: 1, sender_username: 'wxid_self' },
    ],
  }
  const sessions = [
    { username: 'alice', id: 1, lastTimestamp: 1710086400, messageCount: 4 },
    { username: 'bob', id: 2, lastTimestamp: 1710518400, messageCount: 5 },
    { username: 'carol', id: 3, lastTimestamp: 1710777600, messageCount: 2 },
    { username: 'team@chatroom', id: 4, lastTimestamp: 1710680000, messageCount: 2 },
  ]
  const metrics = {
    aggregateCalls: 0,
    aggregateSessionLists: [] as string[][],
    aggregateMessagesScanned: 0,
    cursorOpens: [] as string[],
    cursorCloses: 0,
    rowsFetched: 0,
  }
  const resetMetrics = () => {
    metrics.aggregateCalls = 0
    metrics.aggregateSessionLists = []
    metrics.aggregateMessagesScanned = 0
    metrics.cursorOpens = []
    metrics.cursorCloses = 0
    metrics.rowsFetched = 0
  }
  return { rowsBySession, sessions, metrics, resetMetrics }
})

vi.mock('electron', () => ({
  app: {},
  net: {},
  BrowserWindow: { getAllWindows: () => [] },
}))
vi.mock('./config', () => ({ ConfigService: class {
  get(key: string) {
    if (key === 'myWxid') return 'wxid_self'
    if (key === 'dbPath') return '/fixture/account'
    if (key === 'decryptKey') return 'fixture-key'
    if (key === 'cachePath') return '/fixture/cache'
    if (key === 'privacyLocks') return {}
    return []
  }
  getMyWxidCleaned() { return 'wxid_self' }
  getAccountDir() { return '/fixture/account' }
  static getInstance() { return new this() }
} }))
vi.mock('./avatarCacheService', () => ({ avatarCacheService: {}, protocolUrlToPath: vi.fn() }))
vi.mock('./chatService', () => ({ chatService: { getSessions: vi.fn(), enrichSessionsContactInfo: vi.fn() } }))
vi.mock('./wcdbService', () => ({ wcdbService: {
  open: vi.fn(),
  getAggregateStats: vi.fn(),
  openMessageCursor: vi.fn(),
  fetchMessageBatch: vi.fn(),
  closeMessageCursor: vi.fn(),
  listMessageDbs: vi.fn(),
  getSessionMessageCounts: vi.fn(),
  getDisplayNames: vi.fn(),
  getAvatarUrls: vi.fn(),
  getContactAliasMap: vi.fn(),
  getMessageCount: vi.fn(),
} }))

import { analyticsService } from './analyticsService'
import { chatService } from './chatService'
import { wcdbService } from './wcdbService'

const electronRequireMock = { app: {}, net: {}, BrowserWindow: { getAllWindows: () => [] } }
const moduleLoader = Module as any
const originalModuleLoad = moduleLoader._load

function installElectronRequireShim() {
  // getOverallStatistics uses a bare require('electron') for BrowserWindow.
  moduleLoader._load = function (request: string, ...args: any[]) {
    if (request === 'electron') return electronRequireMock
    return originalModuleLoad.call(this, request, ...args)
  }
}

afterAll(() => {
  moduleLoader._load = originalModuleLoad
})

type ScanMode = 'native' | 'cursor'

function buildNativeAggregate(sessionIds: string[], beginTimestamp = 0, endTimestamp = 0) {
  const aggregate = {
    total: 0, sent: 0, received: 0, firstTime: 0, lastTime: 0,
    typeCounts: {} as Record<number, number>, hourly: {} as Record<number, number>,
    weekday: {} as Record<number, number>, daily: {} as Record<string, number>,
    sentDaily: {} as Record<string, number>, firstSentTime: 0, lastSentTime: 0,
    monthly: {} as Record<string, number>,
    sessions: {} as Record<string, { total: number; sent: number; received: number; lastTime: number }>,
    idMap: {} as Record<string, string>,
  }
  for (const sessionId of sessionIds) {
    const stat = { total: 0, sent: 0, received: 0, lastTime: 0 }
    for (const row of fixture.rowsBySession[sessionId] || []) {
      const createTime = Number(row.create_time)
      if (beginTimestamp > 0 && createTime < beginTimestamp) continue
      if (endTimestamp > 0 && createTime > endTimestamp) continue
      const localType = Number(row.local_type)
      const isSend = row.computed_is_send === 1 || row.computed_is_send === true || row.is_send === 1 || row.is_send === true
      aggregate.total += 1
      stat.total += 1
      aggregate.typeCounts[localType] = (aggregate.typeCounts[localType] || 0) + 1
      if (isSend) {
        aggregate.sent += 1
        stat.sent += 1
        if (!aggregate.firstSentTime || createTime < aggregate.firstSentTime) aggregate.firstSentTime = createTime
        if (createTime > aggregate.lastSentTime) aggregate.lastSentTime = createTime
      } else {
        aggregate.received += 1
        stat.received += 1
      }
      if (aggregate.firstTime === 0 || createTime < aggregate.firstTime) aggregate.firstTime = createTime
      if (createTime > aggregate.lastTime) aggregate.lastTime = createTime
      if (createTime > stat.lastTime) stat.lastTime = createTime
      const date = new Date(createTime * 1000)
      const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
      const dayKey = `${monthKey}-${String(date.getDate()).padStart(2, '0')}`
      aggregate.hourly[date.getHours()] = (aggregate.hourly[date.getHours()] || 0) + 1
      aggregate.weekday[date.getDay()] = (aggregate.weekday[date.getDay()] || 0) + 1
      aggregate.monthly[monthKey] = (aggregate.monthly[monthKey] || 0) + 1
      aggregate.daily[dayKey] = (aggregate.daily[dayKey] || 0) + 1
      if (isSend) aggregate.sentDaily[dayKey] = (aggregate.sentDaily[dayKey] || 0) + 1
    }
    if (stat.total > 0) aggregate.sessions[sessionId] = stat
  }
  return aggregate
}

let cursorSessions = new Map<number, string>()
let nextCursor = 1

function resetAnalyticsCaches() {
  const analytics = analyticsService as any
  analytics.aggregateCache = null
  analytics.fallbackAggregateCache = null
  analytics.cursorAggregate = null
  analytics.aggregatePromise = null
  analytics.selfSentDailyCache = null
  analytics.dailyActivityCache = null
  analytics.wordFrequencyCache = null
}

function configureFixture(mode: ScanMode) {
  cursorSessions = new Map()
  nextCursor = 1
  fixture.resetMetrics()

  vi.mocked(chatService.getSessions).mockResolvedValue({ success: true, sessions: fixture.sessions } as any)
  vi.mocked(chatService.enrichSessionsContactInfo).mockImplementation(async (usernames: string[]) => ({
    success: true,
    contacts: Object.fromEntries(usernames.map((username) => [username, { displayName: `DN:${username}`, avatarUrl: `local://${username}` }])),
  }) as any)
  vi.mocked(wcdbService.open).mockResolvedValue(true as any)
  vi.mocked(wcdbService.getDisplayNames).mockImplementation(async (usernames: string[]) => ({
    success: true,
    map: Object.fromEntries(usernames.map((username) => [username, `DN:${username}`])),
  }) as any)
  vi.mocked(wcdbService.getAvatarUrls).mockResolvedValue({ success: true, map: {} } as any)
  vi.mocked(wcdbService.getContactAliasMap).mockResolvedValue({ success: true, map: {} } as any)
  vi.mocked(wcdbService.getMessageCount).mockResolvedValue({ success: true, count: 0 } as any)
  vi.mocked(wcdbService.listMessageDbs).mockResolvedValue({ success: false } as any)
  vi.mocked(wcdbService.getSessionMessageCounts).mockResolvedValue({ success: false } as any)

  vi.mocked(wcdbService.getAggregateStats).mockImplementation(async (sessionIds: string[], beginTimestamp = 0, endTimestamp = 0) => {
    fixture.metrics.aggregateCalls += 1
    fixture.metrics.aggregateSessionLists.push([...sessionIds])
    if (mode === 'cursor') {
      // Native aggregate reports zero so AnalyticsService falls back to the cursor scan.
      return { success: true, data: { total: 0 } } as any
    }
    fixture.metrics.aggregateMessagesScanned += sessionIds.reduce(
      (count, sessionId) => count + (fixture.rowsBySession[sessionId]?.length || 0),
      0,
    )
    return { success: true, data: buildNativeAggregate(sessionIds, beginTimestamp, endTimestamp) } as any
  })

  vi.mocked(wcdbService.openMessageCursor).mockImplementation(async (sessionId: string) => {
    const cursor = nextCursor++
    cursorSessions.set(cursor, sessionId)
    fixture.metrics.cursorOpens.push(sessionId)
    return { success: true, cursor } as any
  })
  vi.mocked(wcdbService.fetchMessageBatch).mockImplementation(async (cursor: number) => {
    const sessionId = cursorSessions.get(cursor) || ''
    const rows = (fixture.rowsBySession[sessionId] || []).map((row) => ({ ...row }))
    fixture.metrics.rowsFetched += rows.length
    return { success: true, rows, hasMore: false } as any
  })
  vi.mocked(wcdbService.closeMessageCursor).mockImplementation(async () => {
    fixture.metrics.cursorCloses += 1
    return { success: true } as any
  })
}

function scanSnapshot() {
  return {
    aggregateCalls: fixture.metrics.aggregateCalls,
    aggregateSessionLists: fixture.metrics.aggregateSessionLists.map((list) => [...list]),
    aggregateMessagesScanned: fixture.metrics.aggregateMessagesScanned,
    cursorOpens: [...fixture.metrics.cursorOpens],
    cursorCloses: fixture.metrics.cursorCloses,
    rowsFetched: fixture.metrics.rowsFetched,
  }
}

async function runReuseCycle() {
  resetAnalyticsCaches()
  fixture.resetMetrics()
  const overview = await analyticsService.getOverallStatistics()
  const privateRankings = await analyticsService.getContactRankings(10, 0, 0)
  const groupRankings = await analyticsService.getContactRankings(10, 0, 0, { includeGroupChats: true })
  return { overview, privateRankings, groupRankings, scans: scanSnapshot() }
}

async function runTwoColdScansCycle() {
  resetAnalyticsCaches()
  fixture.resetMetrics()
  const overview = await analyticsService.getOverallStatistics()
  // Pre-v1.3.5 rankings used a separate cache scope, forcing a second cold aggregate scan.
  resetAnalyticsCaches()
  const privateRankings = await analyticsService.getContactRankings(10, 0, 0)
  return { overview, privateRankings, scans: scanSnapshot() }
}

describe('cold analytics aggregate reuse benchmark (v1.3.5)', () => {
  beforeEach(() => {
    installElectronRequireShim()
    resetAnalyticsCaches()
    fixture.resetMetrics()
  })

  it.each(['native', 'cursor'] as const)('reuses one cold scan for overview and rankings with %s aggregate', async (mode) => {
    configureFixture(mode)

    const reuse = await runReuseCycle()
    const baseline = await runTwoColdScansCycle()

    expect(reuse.overview.success, JSON.stringify(reuse.overview)).toBe(true)
    expect(reuse.privateRankings.success).toBe(true)
    expect(reuse.groupRankings.success).toBe(true)
    expect(baseline.overview.success).toBe(true)
    expect(baseline.privateRankings.success).toBe(true)

    expect(reuse.overview.data).toMatchObject({
      totalMessages: 13,
      textMessages: 7,
      imageMessages: 1,
      voiceMessages: 2,
      videoMessages: 1,
      emojiMessages: 2,
      otherMessages: 0,
      sentMessages: 6,
      receivedMessages: 7,
      firstMessageTime: 1709913600,
      lastMessageTime: 1710777600,
    })
    expect(reuse.privateRankings.data?.map((row) => ({
      username: row.username,
      displayName: row.displayName,
      avatarUrl: row.avatarUrl,
      wechatId: row.wechatId,
      messageCount: row.messageCount,
      sentCount: row.sentCount,
      receivedCount: row.receivedCount,
      lastMessageTime: row.lastMessageTime,
    }))).toEqual([
      { username: 'bob', displayName: 'DN:bob', avatarUrl: 'local://bob', wechatId: 'bob', messageCount: 5, sentCount: 2, receivedCount: 3, lastMessageTime: 1710518400 },
      { username: 'alice', displayName: 'DN:alice', avatarUrl: 'local://alice', wechatId: 'alice', messageCount: 4, sentCount: 2, receivedCount: 2, lastMessageTime: 1710086400 },
      { username: 'carol', displayName: 'DN:carol', avatarUrl: 'local://carol', wechatId: 'carol', messageCount: 2, sentCount: 1, receivedCount: 1, lastMessageTime: 1710777600 },
    ])
    expect(reuse.groupRankings.data?.map((row) => [row.username, row.messageCount])).toEqual([
      ['bob', 5],
      ['alice', 4],
      ['carol', 2],
      ['team@chatroom', 2],
    ])

    expect(reuse.overview.data).toEqual(baseline.overview.data)
    expect(reuse.privateRankings.data).toEqual(baseline.privateRankings.data)

    const allSessions = ['alice', 'bob', 'carol', 'team@chatroom']
    expect(reuse.scans.aggregateSessionLists).toEqual([allSessions])
    expect(reuse.scans.aggregateCalls).toBe(1)
    expect(baseline.scans.aggregateSessionLists).toEqual([allSessions, allSessions])
    expect(baseline.scans.aggregateCalls).toBe(2)

    if (mode === 'native') {
      expect(reuse.scans.aggregateMessagesScanned).toBe(13)
      expect(baseline.scans.aggregateMessagesScanned).toBe(26)
      expect(reuse.scans.cursorOpens).toEqual([])
      expect(baseline.scans.cursorOpens).toEqual([])
    } else {
      expect(reuse.scans.cursorOpens).toEqual(allSessions)
      expect(baseline.scans.cursorOpens).toEqual([...allSessions, ...allSessions])
      expect(reuse.scans.rowsFetched).toBe(13)
      expect(baseline.scans.rowsFetched).toBe(26)
      expect(reuse.scans.cursorCloses).toBe(4)
      expect(baseline.scans.cursorCloses).toBe(8)
    }
  })
})
