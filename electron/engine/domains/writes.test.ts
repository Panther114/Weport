process.env.TZ = 'Asia/Shanghai'

import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createEngine } from '../core/createEngine'
import type { EngineCore } from '../core/EngineCore'
import { openEncrypted, type Connection } from '../db/cipher'
import { buildFixtureAccount, type BuiltFixture } from '../testing/fixture/builder'
import { ALICE, BOB, defaultFixtureAccount, MOMENT_IDS } from '../testing/fixture/defaultAccount'
import { messageTableName } from './messageTables'
import { CACHE_TABLE, RECALL_MARKER, captureTriggerName, restoreTriggerName } from '../write/antiRecall'

let template: string
let templateBuilt: BuiltFixture
let dir: string
let built: BuiltFixture
let engine: EngineCore
const opened: Connection[] = []

type Call = (...args: unknown[]) => Promise<any>
const call = (name: string): Call => (engine as any).resolve(name)

function rawDb(relative: string): Connection {
  const db = openEncrypted(join(built.accountDir, 'db_storage', relative), { kind: 'passphrase', hex: built.key }, { readonly: false })
  opened.push(db)
  return db
}

// Building the encrypted fixture is slow (key derivation per database), so it
// is built once and each test works on a fresh copy.
beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), 'weport-writes-template-'))
  templateBuilt = buildFixtureAccount(template, defaultFixtureAccount())
})

afterAll(() => {
  rmSync(template, { recursive: true, force: true })
})

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'weport-writes-'))
  cpSync(template, dir, { recursive: true })
  built = { ...templateBuilt, accountDir: join(dir, templateBuilt.accountDir.slice(template.length)) }
  engine = createEngine()
  await engine.open(built.accountDir, built.key)
})

afterEach(async () => {
  for (const db of opened.splice(0)) db.close()
  await engine.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Shard of Bob's chat (single shard in the fixture). */
const bobShard = 'message/message_0.db'
const bobTable = messageTableName(BOB)

describe('anti-recall protection', () => {
  it('installs, reports and removes the triggers per session', async () => {
    expect((await call('checkMessageAntiRevokeTriggers')([BOB])).rows).toEqual([{ sessionId: BOB, success: true, installed: false }])
    const first = await call('installMessageAntiRevokeTriggers')([BOB, ` ${BOB} `, ''])
    expect(first).toEqual({ success: true, rows: [{ sessionId: BOB, success: true, alreadyInstalled: false }] })
    expect((await call('installMessageAntiRevokeTriggers')([BOB])).rows[0].alreadyInstalled).toBe(true)
    expect((await call('checkMessageAntiRevokeTriggers')([BOB])).rows[0].installed).toBe(true)
    expect(await call('uninstallMessageAntiRevokeTriggers')([BOB])).toEqual({ success: true, rows: [{ sessionId: BOB, success: true }] })
    expect((await call('checkMessageAntiRevokeTriggers')([BOB])).rows[0].installed).toBe(false)
  })

  it('reports sessions without message tables', async () => {
    const result = await call('installMessageAntiRevokeTriggers')(['wxid_unknown'])
    expect(result.success).toBe(false)
    expect(result.rows[0]).toMatchObject({ sessionId: 'wxid_unknown', success: false })
    expect((await call('checkMessageAntiRevokeTriggers')(['wxid_unknown'])).rows[0].installed).toBe(false)
    expect((await call('uninstallMessageAntiRevokeTriggers')(['wxid_unknown'])).success).toBe(true)
    expect(await call('installMessageAntiRevokeTriggers')([])).toEqual({ success: true, rows: [] })
  })

  it('keeps a recalled message and adds a marker notice', async () => {
    await call('installMessageAntiRevokeTriggers')([BOB])
    const db = rawDb(bobShard)
    const now = Math.floor(Date.now() / 1000)
    const insert = db.prepare(`INSERT INTO "${bobTable}" (server_id, local_type, sort_seq, real_sender_id, create_time, status, message_content, WCDB_CT_message_content) VALUES (?, ?, ?, 2, ?, 3, ?, 0)`)
    const original = insert.run(9_100_000_000_000_000_001n, 1, BigInt(now) * 1000n, now, 'Message to be recalled.')
    // WeChat recall: delete the original, insert a system notice with the same server id.
    db.prepare(`DELETE FROM "${bobTable}" WHERE local_id = ?`).run(original.lastInsertRowid)
    expect(db.prepare(`SELECT count(*) FROM ${CACHE_TABLE}`).pluck().get()).toBe(1n)
    insert.run(9_100_000_000_000_000_001n, 10000, BigInt(now) * 1000n + 5n, now + 1, '"Bob" recalled a message')

    const rows = db.prepare(`SELECT local_type, message_content FROM "${bobTable}" WHERE server_id = ? ORDER BY local_id`).all(9_100_000_000_000_000_001n) as Array<{ local_type: bigint; message_content: string }>
    expect(rows.map((row) => [Number(row.local_type), row.message_content])).toEqual([
      [1, 'Message to be recalled.'],
      [10000, RECALL_MARKER],
    ])
    expect(db.prepare(`SELECT count(*) FROM ${CACHE_TABLE}`).pluck().get()).toBe(0n)
  })

  it('restores every row deleted under one server id', async () => {
    await call('installMessageAntiRevokeTriggers')([BOB])
    const db = rawDb(bobShard)
    const now = Math.floor(Date.now() / 1000)
    const insert = db.prepare(`INSERT INTO "${bobTable}" (server_id, local_type, sort_seq, create_time, message_content) VALUES (?, ?, ?, ?, ?)`)
    insert.run(77n, 3, 1n, now, 'part one')
    insert.run(77n, 3, 2n, now, 'part two')
    db.prepare(`DELETE FROM "${bobTable}" WHERE server_id = 77`).run()
    insert.run(77n, 10000, 3n, now, 'recalled')
    const contents = db.prepare(`SELECT message_content FROM "${bobTable}" WHERE server_id = 77 ORDER BY local_id`).pluck().all()
    expect(contents).toEqual(['part one', 'part two', RECALL_MARKER])
  })

  it('does not capture deletions of old messages or system notices', async () => {
    await call('installMessageAntiRevokeTriggers')([BOB])
    const db = rawDb(bobShard)
    db.prepare(`DELETE FROM "${bobTable}"`).run()
    expect(db.prepare(`SELECT count(*) FROM ${CACHE_TABLE}`).pluck().get()).toBe(0n)
  })

  it('upgrades triggers installed by Weport 1.x', async () => {
    const db = rawDb(bobShard)
    db.exec(`CREATE TABLE ${CACHE_TABLE} (id INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, local_id INTEGER, server_id INTEGER, local_type INTEGER, sort_seq INTEGER, real_sender_id INTEGER, create_time INTEGER, status INTEGER, upload_status INTEGER, download_status INTEGER, server_seq INTEGER, origin_source INTEGER, source TEXT, message_content TEXT, compress_content TEXT, packed_info_data BLOB, WCDB_CT_message_content INTEGER, WCDB_CT_source INTEGER, deleted_at INTEGER)`)
    db.exec(`CREATE TRIGGER "${captureTriggerName(bobTable)}" AFTER DELETE ON "${bobTable}" BEGIN SELECT 1; END`)
    db.exec(`CREATE TRIGGER "${restoreTriggerName(bobTable)}" BEFORE INSERT ON "${bobTable}" BEGIN SELECT 1; END`)
    expect((await call('checkMessageAntiRevokeTriggers')([BOB])).rows[0].installed).toBe(true)
    expect((await call('installMessageAntiRevokeTriggers')([BOB])).rows[0].alreadyInstalled).toBe(true)
    const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).pluck().get(restoreTriggerName(bobTable)) as string
    expect(sql).toContain(RECALL_MARKER)
  })
})

describe('Moments delete protection', () => {
  it('blocks WeChat deletions but not the user’s own', async () => {
    expect(await call('installSnsBlockDeleteTrigger')()).toEqual({ success: true, alreadyInstalled: false })
    expect(await call('installSnsBlockDeleteTrigger')()).toEqual({ success: true, alreadyInstalled: true })
    expect(await call('checkSnsBlockDeleteTrigger')()).toEqual({ success: true, installed: true })
    const sns = rawDb('sns/sns.db')
    sns.prepare('DELETE FROM SnsTimeLine').run()
    expect(sns.prepare('SELECT count(*) FROM SnsTimeLine').pluck().get()).toBe(3n)

    expect(await call('deleteSnsPost')(String(MOMENT_IDS[0]))).toEqual({ success: true })
    expect(sns.prepare('SELECT count(*) FROM SnsTimeLine').pluck().get()).toBe(2n)
    expect((await call('checkSnsBlockDeleteTrigger')()).installed).toBe(true)
    expect(await call('deleteSnsPost')(String(MOMENT_IDS[0]))).toEqual({ success: false, error: '记录不存在' })
    expect(await call('deleteSnsPost')('abc')).toEqual({ success: false, error: '记录不存在' })

    expect(await call('uninstallSnsBlockDeleteTrigger')()).toEqual({ success: true })
    expect(await call('uninstallSnsBlockDeleteTrigger')()).toEqual({ success: true })
    expect((await call('checkSnsBlockDeleteTrigger')()).installed).toBe(false)
  })
})

describe('message edit and delete', () => {
  it('stores edited text uncompressed', async () => {
    const shard = rawDb('message/message_1.db')
    const table = messageTableName(ALICE)
    const before = shard.prepare(`SELECT create_time, WCDB_CT_message_content AS ct FROM "${table}" WHERE local_id = 3`).get() as { create_time: bigint; ct: bigint }
    expect(before.ct).toBe(4n)
    expect(await call('updateMessage')(ALICE, 3, Number(before.create_time), 'Edited text.')).toEqual({ success: true })
    const after = shard.prepare(`SELECT message_content, compress_content, WCDB_CT_message_content AS ct FROM "${table}" WHERE local_id = 3`).get() as Record<string, unknown>
    expect(after).toEqual({ message_content: 'Edited text.', compress_content: null, ct: 0n })
  })

  it('reports edits and deletions that match no message', async () => {
    expect(await call('updateMessage')(ALICE, 999, 0, 'x')).toEqual({ success: false, error: '未找到消息' })
    expect(await call('updateMessage')(ALICE, 2, 5, 'x')).toEqual({ success: false, error: '未找到消息' })
    expect(await call('deleteMessage')(BOB, 999, 1)).toEqual({ success: false, error: '未找到消息' })
    expect(await call('deleteMessage')('wxid_unknown', 1, 1)).toEqual({ success: false, error: '未找到消息' })
  })

  it('deletes a message matched on local id alone when no time is given', async () => {
    expect((await call('getMessageCount')(BOB)).count).toBe(11)
    expect(await call('deleteMessage')(BOB, 3, 0)).toEqual({ success: true })
    expect((await call('getMessageCount')(BOB)).count).toBe(10)
  })
})

describe('session state', () => {
  it('marks every session read', async () => {
    expect(await call('markAllSessionsRead')()).toEqual({ success: true })
    const session = rawDb('session/session.db')
    expect(session.prepare('SELECT count(*) FROM SessionTable WHERE unread_count <> 0').pluck().get()).toBe(0n)
  })

  it('refuses writes without an open account', async () => {
    await engine.close()
    expect(await call('markAllSessionsRead')()).toEqual({ success: false, error: '数据库未连接' })
  })
})
