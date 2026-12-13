process.env.TZ = 'Asia/Shanghai'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildFixtureAccount } from '../testing/fixture/builder'
import { ALICE, BOB, defaultFixtureAccount, GROUP, OFFICIAL, OWNER } from '../testing/fixture/defaultAccount'
import { createEngine } from '../core/createEngine'
import type { EngineCore } from '../core/EngineCore'
import { MessagesDomain } from './messages'
import { ReportsDomain } from './reports'

const ROOT = mkdtempSync(join(tmpdir(), 'weport-reports-'))
const BUILT = buildFixtureAccount(join(ROOT, 'wechat'), defaultFixtureAccount())
let engine: EngineCore
let reports: ReportsDomain

const BASE = 1765000000

beforeAll(async () => {
  engine = createEngine()
  expect(await engine.open(BUILT.accountDir, BUILT.key)).toBe(true)
  reports = new ReportsDomain(engine.context, new MessagesDomain(engine.context).tables)
})

afterAll(async () => {
  await engine?.close()
  rmSync(ROOT, { recursive: true, force: true })
})

describe('getAvailableYears', () => {
  it('lists years of the selected sessions in descending order', async () => {
    const result = await reports.getAvailableYears([ALICE, BOB, GROUP, OFFICIAL])
    expect(result).toMatchObject({ success: true, data: [2025, 2024, 2023] })
  })

  it('returns no years for an empty or unknown selection', async () => {
    expect(await reports.getAvailableYears([])).toMatchObject({ success: true, data: [] })
    expect(await reports.getAvailableYears(['wxid_missing'])).toMatchObject({ success: true, data: [] })
  })
})

describe('getAggregateStats', () => {
  it('returns the zero shape for an empty selection', async () => {
    const result = await reports.getAggregateStats([], 0, 0)
    expect(result).toMatchObject({
      success: true,
      data: {
        total: 0, sent: 0, received: 0, firstTime: 0, lastTime: 0,
        sessions: {},
        idMap: {},
        hourly: {},
        weekday: {},
        daily: {},
        monthly: {},
        typeCounts: {},
      },
    })
  })

  it('ignores unknown sessions when a known session is present', async () => {
    const result = await reports.getAggregateStats(['wxid_missing', ALICE], 0, 0)
    expect(result.success).toBe(true)
    const data = (result as any).data
    expect(data.total).toBe(18)
    expect(data.sessions[ALICE].total).toBe(18)
    expect(data.sessions[ALICE].senders).toEqual({ '1': 5, '2': 13 })
    expect(Object.keys(data.sessions)).toEqual([ALICE])
  })

  it('treats both range ends as inclusive', async () => {
    const first = await reports.getAggregateStats([ALICE], BASE, BASE)
    expect((first as any).data.total).toBe(1)
    const three = await reports.getAggregateStats([ALICE], BASE, BASE + 120)
    expect((three as any).data.total).toBe(3)
    expect((three as any).data.daily['2025-12-06']).toBe(3)
    const none = await reports.getAggregateStats([ALICE], BASE + 1, BASE + 59)
    expect((none as any).data.total).toBe(0)
  })

  it('returns nothing when the range ends before the first message', async () => {
    const result = await reports.getAggregateStats([ALICE], 0, 1684056599)
    expect(result).toMatchObject({ success: true, data: { total: 0, sessions: {} } })
  })
})

describe('getAnnualReportStats', () => {
  it('returns the zero shape for an unknown session', async () => {
    expect(await reports.getAnnualReportStats(['wxid_missing'], 0, 0)).toMatchObject({
      success: true,
      data: { total: 0, daily: {}, sessions: {} },
    })
  })

  it('limits daily and monthly counts to the requested range', async () => {
    const result = await reports.getAnnualReportStats([ALICE], BASE + 60, BASE + 120)
    const data = (result as any).data
    expect(data.total).toBe(2)
    expect(data.daily).toEqual({ '2025-12-06': 2 })
    expect(data.sessions[ALICE].monthly).toEqual({ '12': 2 })
  })
})

describe('getAnnualReportExtras', () => {
  it('returns an empty object for an empty selection', async () => {
    expect(await reports.getAnnualReportExtras([], 0, 0, 0, 0)).toMatchObject({ success: true, data: {} })
  })

  it('returns zeroed structures for an unknown session', async () => {
    const result = await reports.getAnnualReportExtras(['wxid_missing'], BASE, BASE + 100, 0, 0)
    const data = (result as any).data
    expect(data.streak).toEqual({ sessionId: '', days: 0, startDate: '', endDate: '' })
    expect(data.midnight).toEqual({})
    expect(data.peakDay).toEqual({})
    expect(data.conversation).toEqual({})
    expect(data.response).toEqual({})
    expect(data.topPhrases).toEqual([])
    expect(data.heatmap).toHaveLength(7)
    expect(data.heatmap.every((row: number[]) => row.length === 24 && row.every((value) => value === 0))).toBe(true)
  })
})

describe('getDualReportStats', () => {
  it('returns the zero shape for an unknown session', async () => {
    const result = await reports.getDualReportStats('wxid_missing', 0, 0)
    const data = (result as any).data
    expect(data.counts).toEqual({ total: 0, words: 0, image: 0, voice: 0, emoji: 0 })
    expect(data.monthly).toEqual({})
    expect(data.streak.days).toBe(0)
    expect(data.initiative).toEqual({ initiated: 0, received: 0 })
    expect(data.response).toEqual({ avg: 0, count: 0, fastest: 0, slowest: 0 })
    expect(data.phrases).toEqual([])
    expect(data.myPhrases).toEqual([])
    expect(data.friendPhrases).toEqual([])
    expect(data.emojis).toEqual([])
  })

  it('counts words only for messages inside an inclusive range', async () => {
    const exact = await reports.getDualReportStats(ALICE, BASE, BASE)
    expect((exact as any).data.counts).toMatchObject({ total: 1, words: 9 })
    const upToSecond = await reports.getDualReportStats(ALICE, BASE, BASE + 59)
    expect((upToSecond as any).data.counts.total).toBe(1)
    const throughSecond = await reports.getDualReportStats(ALICE, BASE, BASE + 60)
    expect((throughSecond as any).data.counts).toMatchObject({ total: 2, words: 17 })
  })
})

describe('getGroupStats', () => {
  it('returns the zero shape for an unknown group', async () => {
    expect(await reports.getGroupStats('999@chatroom', 0, 0)).toMatchObject({
      success: true,
      data: { total: 0, sent: 0, received: 0, hourly: {}, typeCounts: {}, sessions: {}, idMap: {} },
    })
  })

  it('includes a group message exactly on the range end', async () => {
    const start = 1765007200
    const last = 1765007440
    const before = await reports.getGroupStats(GROUP, start, last - 1)
    expect((before as any).data.total).toBe(4)
    const inclusive = await reports.getGroupStats(GROUP, start, last)
    expect((inclusive as any).data.total).toBe(5)
    expect((inclusive as any).data.sessions[GROUP].total).toBe(5)
  })
})

describe('getMyFootprintStats', () => {
  it('returns an empty footprint when no session lists are given', async () => {
    const result = await reports.getMyFootprintStats({ beginTimestamp: BASE, endTimestamp: BASE + 1000, myWxid: OWNER })
    const data = (result as any).data
    expect(data.private_sessions).toEqual([])
    expect(data.mentions).toEqual([])
    expect(data.mention_groups).toEqual([])
    expect(data.summary).toEqual({
      private_inbound_people: 0,
      private_outbound_people: 0,
      private_replied_people: 0,
      private_reply_rate: 0,
      mention_count: 0,
      mention_group_count: 0,
    })
    expect(data.diagnostics.scanned_dbs).toBe(4)
    expect(data.diagnostics.truncated).toBe(false)
  })

  it('summarises an explicit private session and its replies', async () => {
    const result = await reports.getMyFootprintStats({ myWxid: OWNER, privateSessionIds: [ALICE] })
    const data = (result as any).data
    expect(data.private_sessions).toHaveLength(1)
    expect(data.private_sessions[0]).toMatchObject({
      session_id: ALICE,
      incoming_count: 13,
      outgoing_count: 5,
      replied: true,
      first_incoming_ts: 1684056600,
      first_reply_ts: 1726932000,
      latest_ts: 1765090420,
    })
    expect(data.summary).toMatchObject({
      private_inbound_people: 1,
      private_outbound_people: 1,
      private_replied_people: 1,
      private_reply_rate: 100,
    })
  })

  it('applies the range to private-session counts', async () => {
    const result = await reports.getMyFootprintStats({
      myWxid: OWNER,
      privateSessionIds: [ALICE],
      beginTimestamp: BASE,
      endTimestamp: BASE + 120,
    })
    const session = (result as any).data.private_sessions[0]
    expect(session).toMatchObject({ incoming_count: 2, outgoing_count: 1, replied: true })
  })

  it('reports no mentions for a group without mention metadata', async () => {
    const result = await reports.getMyFootprintStats({ myWxid: OWNER, groupSessionIds: [GROUP] })
    const data = (result as any).data
    expect(data.mentions).toEqual([])
    expect(data.mention_groups).toEqual([])
    expect(data.summary.mention_count).toBe(0)
    expect(data.summary.mention_group_count).toBe(0)
  })
})
