import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createEngine } from '../core/createEngine'
import type { EngineCore } from '../core/EngineCore'
import { openEncrypted } from '../db/cipher'
import { buildFixtureAccount, type BuiltFixture } from '../testing/fixture/builder'
import { ALICE, defaultFixtureAccount } from '../testing/fixture/defaultAccount'
import { messageTableName } from './messageTables'

interface Received {
  type: string
  json: Record<string, unknown>
}

describe('database monitor', () => {
  let root: string
  let built: BuiltFixture
  let engine: EngineCore
  const events: Received[] = []

  const nextEvent = async (match: (event: Received) => boolean, timeoutMs = 5000): Promise<Received> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = events.find(match)
      if (found) return found
      if (Date.now() > deadline) throw new Error(`no matching event; received ${JSON.stringify(events)}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  /** Writes like WeChat does: a separate writer appending to the WAL. */
  const write = (file: string, sql: string, ...params: unknown[]): void => {
    const db = openEncrypted(file, { kind: 'passphrase', hex: built.key }, { readonly: false })
    try {
      db.pragma('journal_mode = WAL')
      db.pragma('wal_autocheckpoint = 0')
      db.prepare(sql).run(...params)
    } finally {
      db.close()
    }
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'weport-monitor-'))
    built = buildFixtureAccount(root, defaultFixtureAccount())
    engine = createEngine()
    engine.setEventSink((type, payload) => {
      if (type !== 'monitor') return
      const { type: action, json } = payload as { type: string; json: string }
      events.push({ type: action, json: JSON.parse(json) })
    })
    expect(await engine.open(built.accountDir, built.key)).toBe(true)
    expect(await engine.resolve('setMonitor')!()).toEqual({ success: true })
  })
  afterAll(async () => {
    await engine.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('names the message table whose newest message advanced', async () => {
    const shard = join(built.storageDir, 'message', 'message_0.db')
    const table = messageTableName(ALICE)
    write(shard, `INSERT INTO "${table}"(local_id, server_id, local_type, sort_seq, real_sender_id, create_time, status,
      upload_status, download_status, server_seq, origin_source, source, message_content, compress_content, packed_info_data,
      WCDB_CT_message_content, WCDB_CT_source)
      SELECT max(local_id) + 1, 0, 1, max(sort_seq) + 1, 1, max(create_time) + 1, 3, 0, 0, 0, 0, '', 'monitor probe', '', X'', 0, 0 FROM "${table}"`)
    const event = await nextEvent((e) => e.json.db === 'message_0.db')
    expect(event).toEqual({ type: 'update', json: { action: 'update', db: 'message_0.db', table: 'message', tables: [table] } })
  })

  it('reports session changes by database kind', async () => {
    write(join(built.storageDir, 'session', 'session.db'), 'UPDATE SessionTable SET unread_count = unread_count + 1 WHERE username = ?', ALICE)
    const event = await nextEvent((e) => e.json.db === 'session.db')
    expect(event.json).toEqual({ action: 'update', db: 'session.db', table: 'session' })
  })

  it('stops when the account closes', async () => {
    await engine.close()
    events.length = 0
    write(join(built.storageDir, 'session', 'session.db'), 'UPDATE SessionTable SET unread_count = 0 WHERE username = ?', ALICE)
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(events).toEqual([])
  })
})
