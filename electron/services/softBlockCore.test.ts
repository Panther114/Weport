import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { WcdbCore } from './wcdbCore'

const TARGET = 'wxid_target'
const GROUP = '1@chatroom'
const DIRECT_TABLE = `Msg_${'a'.repeat(32)}`
const GROUP_TABLE = `Msg_${'b'.repeat(32)}`
const COLUMNS = 'local_id INTEGER PRIMARY KEY AUTOINCREMENT, server_id INTEGER, local_type INTEGER, create_time INTEGER, real_sender_id INTEGER, message_content TEXT'

/** WcdbCore with its native calls replaced by two real SQLite databases. */
function fixture() {
  const message = new DatabaseSync(':memory:')
  const session = new DatabaseSync(':memory:')
  message.exec(`CREATE TABLE "${DIRECT_TABLE}" (${COLUMNS}); CREATE TABLE "${GROUP_TABLE}" (${COLUMNS});
    CREATE TABLE Name2Id(user_name TEXT PRIMARY KEY); INSERT INTO Name2Id(rowid, user_name) VALUES (1, 'wxid_me')`)
  session.exec(`CREATE TABLE SessionTable(username TEXT PRIMARY KEY, summary TEXT, unread_count INTEGER, last_msg_sender TEXT)`)
  const writes: string[] = []
  const core = new WcdbCore() as any
  core.listMessageDbs = async () => ({ success: true, data: ['message.db'] })
  core.ensureReady = () => true
  core.resolveSoftBlockSessionDbPath = () => 'session.db'
  core.getMessageTables = async (id: string) => ({
    success: true,
    tables: [{ db_path: 'message.db', table_name: id === GROUP ? GROUP_TABLE : DIRECT_TABLE }],
  })
  core.getGroupMembers = async () => ({ success: true, members: [{ username: TARGET }] })
  core.execQuery = async (kind: string, _path: string, sql: string) => {
    const db = kind === 'session' ? session : message
    try {
      if (/^\s*(SELECT|PRAGMA)/i.test(sql)) return { success: true, rows: db.prepare(sql).all() }
      writes.push(sql)
      db.exec(sql)
      return { success: true, rows: [] }
    } catch (error) { return { success: false, error: String(error) } }
  }
  const receive = (table: string, serverId: number, createTime: number, text: string) => message
    .prepare(`INSERT INTO "${table}" (server_id, local_type, create_time, real_sender_id, message_content) VALUES (?, 1, ?, 2, ?)`)
    .run(serverId, createTime, text)
  const texts = (table: string) => message.prepare(`SELECT message_content AS t FROM "${table}" ORDER BY local_id`).all().map((row: any) => row.t)
  return { core, message, writes, receive, texts }
}

const request = { targetUsername: TARGET, sessionIds: [TARGET, GROUP], blockedAt: 100_000 }

describe('soft block engine flow', () => {
  it('guards chats before the contact appears, then writes nothing when already up to date', async () => {
    const f = fixture()
    const applied = await f.core.applySoftBlock(request)
    expect(applied).toMatchObject({ success: true, tableCount: 2, groupCount: 1 })

    // The sender's Name2Id row only appears with their first message.
    f.message.exec(`INSERT INTO Name2Id(rowid, user_name) VALUES (2, '${TARGET}')`)
    expect(() => f.receive(DIRECT_TABLE, 1, 200, 'direct')).toThrow('weport soft block')
    expect(() => f.receive(GROUP_TABLE, 2, 201, 'group')).toThrow('weport soft block')
    expect(f.texts(DIRECT_TABLE)).toEqual([])
    expect(f.texts(GROUP_TABLE)).toEqual([])

    const first = await f.core.readSoftBlockMessages({ offset: 0, limit: 1 })
    expect(first).toMatchObject({ success: true, hasMore: true, rows: [{ session_id: GROUP, message_content: 'group', sender_username: TARGET }] })
    expect(await f.core.readSoftBlockMessages({ offset: 1, limit: 1 })).toMatchObject({ hasMore: false, rows: [{ message_content: 'direct' }] })
    expect(await f.core.readSoftBlockMessages({ sessionId: TARGET, startTime: 201, offset: 0, limit: 10 })).toMatchObject({ rows: [] })
    expect(await f.core.readSoftBlockMessages({ targetUsername: 'other', offset: 0, limit: 10 })).toMatchObject({ rows: [] })
    expect(await f.core.readSoftBlockMessages({ scope: 'private', offset: 0, limit: 10 })).toMatchObject({ rows: [{ message_content: 'direct' }] })
    expect(await f.core.readSoftBlockMessages({ scope: 'group', offset: 0, limit: 10 })).toMatchObject({ rows: [{ message_content: 'group' }] })
    f.writes.length = 0
    expect(await f.core.applySoftBlock(request)).toMatchObject({ success: true, capturedCount: 2 })
    expect(f.writes).toEqual([])
  })

  it('sweeps what arrived without a trigger, rejects writes, and restores on removal', async () => {
    const f = fixture()
    f.message.exec(`INSERT INTO Name2Id(rowid, user_name) VALUES (2, '${TARGET}')`)
    f.receive(DIRECT_TABLE, 1, 50, 'old')
    f.receive(DIRECT_TABLE, 2, 150, 'slipped')

    expect(await f.core.applySoftBlock(request)).toMatchObject({ success: true, capturedCount: 1 })
    expect(f.texts(DIRECT_TABLE)).toEqual(['old'])

    expect(await f.core.applySoftBlock(request)).toMatchObject({ success: true })
    expect(() => f.receive(DIRECT_TABLE, 3, 300, 'rejected')).toThrow('weport soft block')

    const removed = await f.core.removeSoftBlock(request)
    expect(removed).toMatchObject({ success: true, restoredCount: 2 })
    expect(f.texts(DIRECT_TABLE).sort()).toEqual(['old', 'rejected', 'slipped'])
    expect(f.message.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '_weport_%'").get()).toEqual({ n: 0 })
  })

  it('preserves the vault and trigger when a restore fails', async () => {
    const f = fixture()
    f.message.exec(`INSERT INTO Name2Id(rowid, user_name) VALUES (2, '${TARGET}')`)
    await f.core.applySoftBlock(request)
    expect(() => f.receive(DIRECT_TABLE, 1, 200, 'retain')).toThrow()
    f.message.exec(`CREATE TRIGGER prevent_restore BEFORE INSERT ON "${DIRECT_TABLE}" BEGIN SELECT RAISE(IGNORE); END`)
    expect(await f.core.removeSoftBlock(request)).toMatchObject({ success: false })
    expect((await f.core.readSoftBlockMessages({ offset: 0, limit: 5 })).rows).toHaveLength(1)
    f.message.exec('DROP TRIGGER prevent_restore')
    expect(await f.core.removeSoftBlock(request)).toMatchObject({ success: true, restoredCount: 1 })
    expect(f.texts(DIRECT_TABLE)).toEqual(['retain'])
  })

  it('keeps empty vaults used by other rules, even when session inventory is empty', async () => {
    const f = fixture()
    f.message.exec(`INSERT INTO Name2Id(rowid, user_name) VALUES (2, '${TARGET}'), (3, 'second')`)
    await f.core.applySoftBlock(request)
    await f.core.applySoftBlock({ ...request, targetUsername: 'second' })
    f.core.getMessageTables = async () => ({ success: true, tables: [] })
    expect(await f.core.removeSoftBlock({ ...request, targetUsername: 'second' })).toMatchObject({ success: true })
    expect(() => f.receive(GROUP_TABLE, 10, 201, 'still here')).toThrow('weport soft block')
    expect(await f.core.removeSoftBlock(request)).toMatchObject({ restoredCount: 1 })
    expect(f.texts(GROUP_TABLE)).toEqual(['still here'])
  })
})
