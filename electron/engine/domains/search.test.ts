import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createEngine } from '../core/createEngine'
import type { EngineCore } from '../core/EngineCore'
import { buildFixtureAccount, type BuiltFixture } from '../testing/fixture/builder'
import { ALICE, BOB, defaultFixtureAccount, OWNER } from '../testing/fixture/defaultAccount'

describe('message search', () => {
  let root: string
  let built: BuiltFixture
  let engine: EngineCore

  const search = async (keyword: string, options: { sessionId?: string; limit?: number; offset?: number; begin?: number; end?: number } = {}): Promise<any[]> => {
    const handler = engine.resolve('searchMessages')
    if (!handler) throw new Error('missing searchMessages')
    const result = await handler(keyword, options.sessionId ?? '', options.limit ?? 50, options.offset ?? 0, options.begin ?? 0, options.end ?? 0) as { success: boolean; messages: any[] }
    expect(result.success).toBe(true)
    return result.messages
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'weport-search-'))
    built = buildFixtureAccount(root, defaultFixtureAccount())
    engine = createEngine()
    expect(await engine.open(built.accountDir, built.key)).toBe(true)
  })
  afterAll(async () => {
    await engine.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('returns the indexed row fields as strings, newest first', async () => {
    const rows = await search('garden')
    expect(rows.length).toBeGreaterThan(2)
    expect(Object.keys(rows[0])).toEqual([
      '_session_id', 'computed_is_send', 'content', 'create_time', 'is_send', 'local_id', 'local_type', 'real_sender_id', 'sender_username', 'sort_seq',
    ])
    for (let i = 1; i < rows.length; i += 1) expect(BigInt(rows[i - 1].sort_seq) >= BigInt(rows[i].sort_seq)).toBe(true)
    const mine = rows.find((row) => row.sender_username === OWNER)
    expect(mine).toMatchObject({ is_send: '1', computed_is_send: '1' })
    expect(rows.find((row) => row.sender_username !== OWNER)).toMatchObject({ is_send: '0', computed_is_send: '0' })
  })

  it('matches ASCII case-insensitively and app-message titles', async () => {
    const lower = await search('garden')
    expect(await search('GARDEN')).toEqual(lower)
    expect(lower.some((row) => row.content === 'Garden volunteers' && BigInt(row.local_type) > 0xffffffffn)).toBe(true)
  })

  it('treats LIKE wildcards literally', async () => {
    expect(await search('%')).toEqual([])
    expect(await search('_')).toEqual([])
  })

  it('pages one ordered list', async () => {
    const all = await search('the')
    expect(all.length).toBeGreaterThan(6)
    const pages = [...await search('the', { limit: 3 }), ...await search('the', { limit: 3, offset: 3 })]
    expect(pages).toEqual(all.slice(0, 6))
  })

  it('filters by chat and inclusive time range', async () => {
    const alice = await search('the', { sessionId: ALICE })
    expect(alice.length).toBeGreaterThan(0)
    expect(alice.every((row) => row._session_id === ALICE)).toBe(true)
    const bob = await search('the', { sessionId: BOB })
    const time = Number(bob[0].create_time)
    const exact = await search('the', { sessionId: BOB, begin: time, end: time })
    expect(exact.map((row) => row.create_time)).toEqual(bob.filter((row) => Number(row.create_time) === time).map((row) => row.create_time))
  })

  it('returns nothing for an empty keyword or an unknown chat', async () => {
    expect(await search('')).toEqual([])
    expect(await search('garden', { sessionId: 'wxid_not_a_contact' })).toEqual([])
  })
})
