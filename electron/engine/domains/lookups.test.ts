process.env.TZ = 'Asia/Shanghai'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createEngine } from '../core/createEngine'
import type { EngineCore } from '../core/EngineCore'
import { buildFixtureAccount } from '../testing/fixture/builder'
import { ALICE, BOB, defaultFixtureAccount, GROUP, OFFICIAL } from '../testing/fixture/defaultAccount'

type Row = Record<string, unknown>
type Result = { success: boolean; error?: string } & Record<string, unknown>

const UNKNOWN = 'wxid_not_in_account'

let engine: EngineCore
let scratch: string

function call(method: string, ...args: unknown[]): Promise<Result> {
  const fn = engine.resolve(method)
  if (!fn) throw new Error(`engine method not implemented: ${method}`)
  return Promise.resolve(fn(...args)) as Promise<Result>
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'weport-lookups-test-'))
  const built = buildFixtureAccount(scratch, defaultFixtureAccount())
  engine = createEngine()
  if (!(await engine.open(built.accountDir, built.key))) throw new Error('fixture account did not open')
}, 120_000)

afterAll(async () => {
  await engine?.close()
  if (scratch) rmSync(scratch, { recursive: true, force: true })
})

const messages = async (sessionId: string, limit = 100, offset = 0): Promise<Row[]> =>
  (await call('getMessages', sessionId, limit, offset)).messages as Row[]

describe('getMessages', () => {
  it('merges shards and pages newest first', async () => {
    const rows = await messages(ALICE, 3, 0)
    expect(rows.map((row) => row.local_id)).toEqual(['18', '17', '16'])
    expect(rows[0].table_name).toBe('Msg_6762a7f92300e1619009be7220e65213')
    expect(String(rows[0]._db_path)).toMatch(/message_2\.db$/)
  })

  it('returns the remainder from the offset and all rows for limit zero', async () => {
    expect((await messages(ALICE, 5, 16)).map((row) => row.local_id)).toEqual(['10', '9'])
    expect(await messages(ALICE, 0)).toHaveLength(18)
  })

  it('returns an empty list for an unknown session', async () => {
    expect(await messages(UNKNOWN)).toEqual([])
  })
})

describe('single message reads', () => {
  it('finds a message by local id across shards', async () => {
    const response = await call('getMessageById', ALICE, 9)
    const message = response.message as Row
    expect(message.create_time).toBe('1684056600')
    expect(String(message._db_path)).toMatch(/message_0\.db$/)
    expect(message.sender_username).toBe(ALICE)
  })

  it('reports a missing local id and an unknown session', async () => {
    expect((await call('getMessageById', BOB, 999)).error).toBe('未找到消息')
    expect((await call('getMessageById', UNKNOWN, 1)).success).toBe(false)
  })

  it('projects three columns for a server id and returns null otherwise', async () => {
    const first = (await messages(ALICE, 1, 0))[0]
    const found = await call('getMessageByServerId', ALICE, first.server_id)
    expect(found.row).toEqual({
      compress_content: '',
      local_type: '1',
      message_content: first.message_content,
    })
    expect((await call('getMessageByServerId', ALICE, '1')).row).toBeNull()
    expect((await call('getMessageByServerId', ALICE, 'not-a-number')).row).toBeNull()
  })
})

describe('getMessagesByType', () => {
  it('orders in both directions and projects db_path', async () => {
    const newest = (await call('getMessagesByType', ALICE, 1, false, 10, 0)).rows as Row[]
    expect(newest[0].create_time).toBe('1765090420')
    expect(newest.at(-1)?.create_time).toBe('1684056600')
    expect(newest[0].db_path).toBeDefined()
    expect(newest[0]._db_path).toBeUndefined()
    expect(newest[0].sender_username).toBeUndefined()

    const oldest = (await call('getMessagesByType', ALICE, 1, true, 1, 0)).rows as Row[]
    expect(oldest[0].create_time).toBe('1684056600')
  })

  it('compares the full 64-bit value, including the subtype bits', async () => {
    expect((await call('getMessagesByType', BOB, 49, true, 10, 0)).rows).toEqual([])
    const file = (await call('getMessagesByType', ALICE, 25769803825, false, 10, 0)).rows as Row[]
    expect(file).toHaveLength(1)
    expect(file[0].local_type).toBe('25769803825')
  })

  it('pages and handles an unknown session', async () => {
    const page = (await call('getMessagesByType', ALICE, 1, false, 2, 1)).rows as Row[]
    expect(page.map((row) => row.local_id)).toEqual(['5', '3'])
    expect((await call('getMessagesByType', UNKNOWN, 1, false, 10, 0)).rows).toEqual([])
  })
})

describe('table metadata', () => {
  const table = 'Msg_6762a7f92300e1619009be7220e65213'
  const db = () => join(scratch, 'wxid_fixtureowner_f1a2', 'db_storage', 'message', 'message_2.db')

  it('reads message meta in ascending order', async () => {
    const rows = (await call('getMessageMeta', db(), table, 2, 1)).rows as Row[]
    expect(rows).toEqual([
      { computed_is_send: '1', create_time: '1765086460', local_type: '244813135921', real_sender_id: '1' },
      { computed_is_send: '0', create_time: '1765086520', local_type: '21474836529', real_sender_id: '2' },
    ])
    expect((await call('getMessageMeta', db(), 'Msg_absent', 2, 0)).rows).toEqual([])
  })

  it('reports the table time range and empty bounds', async () => {
    const range = (await call('getMessageTableTimeRange', db(), table)).data as Row
    expect(range).toEqual({ column: 'create_time', first_ts: 1765086400, last_ts: 1765090420 })
    expect((await call('getMessageTableTimeRange', db(), 'Msg_absent')).data).toEqual({ column: '', first_ts: 0, last_ts: 0 })
    expect((await call('getMessageTableTimeRange', db().replace('message_2.db', 'message_97.db'), table)).data).toEqual({ column: '', first_ts: 0, last_ts: 0 })
    expect((await call('getMessageMeta', db().replace('message_2.db', 'message_97.db'), table, 2, 0)).rows).toEqual([])
  })

  it('returns the stored schema and an empty string when absent', async () => {
    const schema = (await call('getTableSchema', 'message', db(), table)).schema as string
    expect(schema).toMatch(/^CREATE TABLE Msg_6762a7f92300e1619009be7220e65213\(/)
    expect(await call('getTableSchema', 'message', db(), 'Msg_absent')).toEqual({ success: false, error: 'table_not_found' })
    expect(await call('getTableSchema', 'message', db().replace('message_2.db', 'message_97.db'), table)).toEqual({ success: false, error: 'table_not_found' })
    expect((await call('getTableSchema', 'contact', '', 'contact')).schema).toMatch(/^CREATE TABLE contact/)
  })
})

describe('getMediaStream', () => {
  it('returns image and video items newest first', async () => {
    const response = await call('getMediaStream', { sessionId: ALICE, mediaType: 'all', limit: 50, offset: 0 })
    const items = response.items as Row[]
    expect(items.map((item) => item.mediaType)).toEqual(['video', 'image'])
    expect(response.nextOffset).toBe(2)
    expect(response.hasMore).toBe(false)
    expect(response.nativeRows).toBe(2)
    expect(response.streamSource).toBe('native')
    expect(items[0].sessionDisplayName).toBe('Alice (Garden)')
    expect(items[0].videoMd5).toBe('0c1d2e3f4a5b69788796a5b4c3d2e1f0')
    expect(String(items[0].content)).toContain('<videomsg')
    expect(items[1].imageMd5).toBe('5a3b0d2e8f4c6197b2d3e4f506172839')
    expect(items[1].content).toBeUndefined()
  })

  it('filters by media type and handles an unknown session', async () => {
    const images = (await call('getMediaStream', { sessionId: ALICE, mediaType: 'image' })).items as Row[]
    expect(images).toHaveLength(1)
    const empty = await call('getMediaStream', { sessionId: UNKNOWN })
    expect(empty.items).toEqual([])
    expect(empty.nextOffset).toBe(0)
  })

  it('scans every session when none is requested', async () => {
    const videos = (await call('getMediaStream', { mediaType: 'video' })).items as Row[]
    expect(videos).toHaveLength(1)
    expect(videos[0].sessionId).toBe(ALICE)
    expect(videos[0].sessionDisplayName).toBe('Alice (Garden)')
  })
})

describe('type statistics', () => {
  it('counts each media and app-message kind for a private chat', async () => {
    const data = (await call('getSessionMessageTypeStats', ALICE, 0, 0)).data as Row
    expect(data).toEqual({
      call_messages: 1,
      emoji_messages: 1,
      file_messages: 1,
      first_timestamp: 1684056600,
      group_my_messages: 0,
      group_sender_count: 0,
      image_messages: 1,
      last_timestamp: 1765090420,
      red_packet_messages: 0,
      total_messages: 18,
      transfer_messages: 0,
      video_messages: 1,
      voice_messages: 0,
    })
  })

  it('counts transfer, red packet and voice messages', async () => {
    const data = (await call('getSessionMessageTypeStats', BOB, 0, 0)).data as Row
    expect(data.total_messages).toBe(11)
    expect(data.voice_messages).toBe(1)
    expect(data.transfer_messages).toBe(1)
    expect(data.red_packet_messages).toBe(1)
    expect(data.file_messages).toBe(0)
  })

  it('counts group senders and the owner\'s own group messages', async () => {
    const data = (await call('getSessionMessageTypeStats', GROUP, 0, 0)).data as Row
    expect(data.total_messages).toBe(8)
    expect(data.group_sender_count).toBe(4)
    expect(data.group_my_messages).toBe(2)
    expect(data.first_timestamp).toBe(1765007200)
  })

  it('applies inclusive range bounds and rejects a reversed range', async () => {
    const bounded = (await call('getSessionMessageTypeStats', BOB, 1765004200, 1765004500)).data as Row
    expect(bounded.total_messages).toBe(6)
    expect(bounded.first_timestamp).toBe(1765004200)
    expect(bounded.last_timestamp).toBe(1765004500)
    const reversed = (await call('getSessionMessageTypeStats', BOB, 1765004500, 1765004200)).data as Row
    expect(reversed.total_messages).toBe(0)
    const shifted = (await call('getSessionMessageTypeStats', BOB, 1765004201, 0)).data as Row
    expect(shifted.total_messages).toBe(7)
  })

  it('returns zeros for an unknown session', async () => {
    const data = (await call('getSessionMessageTypeStats', UNKNOWN, 0, 0)).data as Row
    expect(data.total_messages).toBe(0)
    expect(data.first_timestamp).toBe(0)
    expect(data.last_timestamp).toBe(0)
    expect(data.group_sender_count).toBe(0)
  })

  it('batches by session, normalises ids and includes unknown sessions', async () => {
    const batch = await call('getSessionMessageTypeStatsBatch', [ALICE, ` ${ALICE} `, '', OFFICIAL, UNKNOWN], {})
    const data = batch.data as Record<string, Row>
    expect(Object.keys(data).sort()).toEqual([ALICE, OFFICIAL, UNKNOWN].sort())
    expect(data[ALICE].total_messages).toBe(18)
    expect(data[OFFICIAL].total_messages).toBe(2)
    expect(data[UNKNOWN].total_messages).toBe(0)
    expect((await call('getSessionMessageTypeStatsBatch', [])).data).toEqual({})
  })

  it('honours the timestamp options and the sender-count switch', async () => {
    const batch = await call('getSessionMessageTypeStatsBatch', [ALICE, GROUP], {
      beginTimestamp: 1735660800,
      endTimestamp: 1767196799,
      includeGroupSenderCount: false,
    })
    const data = batch.data as Record<string, Row>
    expect(data[ALICE].total_messages).toBe(16)
    expect(data[ALICE].first_timestamp).toBe(1765000000)
    expect(data[GROUP].group_sender_count).toBe(0)
  })
})

describe('date statistics', () => {
  const expected = { '2023-05-14': 1, '2024-09-21': 1, '2025-12-06': 4, '2025-12-07': 12 }

  it('groups timestamps by local calendar date', async () => {
    expect((await call('getSessionMessageDateCounts', ALICE)).counts).toEqual(expected)
    expect((await call('getSessionMessageDateCounts', UNKNOWN)).counts).toEqual({})
  })

  it('batches date counts and keeps unknown sessions empty', async () => {
    const batch = await call('getSessionMessageDateCountsBatch', [ALICE, BOB, UNKNOWN, ALICE])
    const data = batch.data as Record<string, Record<string, number>>
    expect(data[ALICE]).toEqual(expected)
    expect(data[BOB]).toEqual({ '2025-12-06': 11 })
    expect(data[UNKNOWN]).toEqual({})
    expect((await call('getSessionMessageDateCountsBatch', [])).data).toEqual({})
  })
})
