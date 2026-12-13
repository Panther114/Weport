import Database from 'better-sqlite3-multiple-ciphers'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { EngineCore } from '../core/EngineCore'
import { createEngine } from '../core/createEngine'
import { dispatch } from '../host/dispatch'
import { FIXTURE_KEY, buildFixtureAccount, type BuiltFixture } from '../testing/fixture/builder'
import { ALICE, BOB, CAROL, GROUP, OFFICIAL, OWNER, defaultFixtureAccount } from '../testing/fixture/defaultAccount'

/**
 * Contact and group requests against the synthetic account
 * (docs/engine/specs/contacts.md). The recorded host trace covers the default
 * rows only; these cases add unknown usernames, empty requests, remarks versus
 * nicknames when both exist, and the group membership tables.
 */

let engine: EngineCore
let fixture: BuiltFixture
let root: string

async function request(type: string, payload: Record<string, unknown> = {}): Promise<any> {
  const response = await dispatch(engine, type, payload)
  expect(response.error).toBeUndefined()
  return response.result
}

function openContactDb(): Database.Database {
  const db = new Database(join(fixture.storageDir, 'contact', 'contact.db'))
  db.pragma(`cipher='sqlcipher'`)
  db.pragma('legacy=4')
  db.pragma(`hexkey='${FIXTURE_KEY}'`)
  return db
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'weport-contacts-'))
  fixture = buildFixtureAccount(join(root, 'wechat'), defaultFixtureAccount())
  engine = createEngine()
  expect(await engine.open(fixture.accountDir, FIXTURE_KEY)).toBe(true)
})

afterAll(async () => {
  await engine?.close()
  rmSync(root, { recursive: true, force: true })
})

describe('contact lookup', () => {
  it('reports an unknown username as an empty contact', async () => {
    expect(await request('getContact', { username: 'wxid_fixture_unknown' }))
      .toEqual({ success: true, contact: {} })
    expect(await request('getContact', { username: OWNER }))
      .toEqual({ success: true, contact: { username: OWNER, alias: '', remark: '', nickName: 'Fixture Owner' } })
  })

  it('resolves a remark before a nickname and a nickname before the username', async () => {
    expect(await request('getContact', { username: ALICE }))
      .toEqual({ success: true, contact: { username: ALICE, alias: 'alice_garden', remark: 'Alice (Garden)', nickName: 'Alice Chen' } })
    expect(await request('getDisplayNames', { usernames: [ALICE, BOB, 'wxid_fixture_unknown'] }))
      .toEqual({
        success: true,
        map: { [ALICE]: 'Alice (Garden)', [BOB]: 'Bob Li', wxid_fixture_unknown: 'wxid_fixture_unknown' },
      })
    expect(await request('getContactAliasMap', { usernames: [ALICE, BOB] }))
      .toEqual({ success: true, map: { [ALICE]: 'alice_garden' } })
  })

  it('returns compact rows in contact order with remarks where present', async () => {
    const all = await request('getContactsCompact', { usernames: [] })
    expect(all.contacts.map((contact: { username: string }) => contact.username))
      .toEqual([OWNER, ALICE, BOB, CAROL, GROUP, OFFICIAL])
    expect(all.contacts[1]).toEqual({
      username: ALICE,
      user_name: ALICE,
      encrypt_username: '',
      encrypt_user_name: '',
      remark: 'Alice (Garden)',
      nick_name: 'Alice Chen',
      alias: 'alice_garden',
      local_type: 1,
      flag: 3,
      quan_pin: '',
    })
    const subset = await request('getContactsCompact', { usernames: [BOB, 'wxid_fixture_unknown', ALICE] })
    expect(subset.contacts.map((contact: { username: string }) => contact.username)).toEqual([ALICE, BOB])
    expect(subset.contacts[1].remark).toBe('')
  })

  it('marks friends by local type and omits unknown rows from alias maps', async () => {
    expect(await request('getContactFriendFlags', { usernames: [ALICE, CAROL, GROUP, 'wxid_fixture_unknown'] }))
      .toEqual({ success: true, map: { [ALICE]: true, [CAROL]: false, [GROUP]: false, wxid_fixture_unknown: false } })
    expect(await request('getContactAliasMap', { usernames: ['wxid_fixture_unknown'] }))
      .toEqual({ success: true, map: {} })
  })
})

describe('empty and unknown requests', () => {
  it('returns empty maps for empty username lists', async () => {
    expect(await request('getDisplayNames', { usernames: [] })).toEqual({ success: true, map: {} })
    expect(await request('getAvatarUrls', { usernames: [] })).toEqual({ success: true, map: {} })
    expect(await request('getHeadImageBuffers', { usernames: [] })).toEqual({ success: true, map: {} })
    expect(await request('getContactAliasMap', { usernames: [] })).toEqual({ success: true, map: {} })
    expect(await request('getContactFriendFlags', { usernames: [] })).toEqual({ success: true, map: {} })
    expect(await request('getGroupMemberCounts', { chatroomIds: [] })).toEqual({ success: true, map: {} })
    expect(await request('getContactStatus', { usernames: [] })).toEqual({ success: true, map: {}, rawKeys: [] })
  })

  it('returns empty group results for an unknown chatroom', async () => {
    const unknown = 'wxid_fixture_unknown@chatroom'
    expect(await request('getGroupMembers', { chatroomId: unknown })).toEqual({ success: true, members: [] })
    expect(await request('getGroupMemberCount', { chatroomId: unknown })).toEqual({ success: true, count: 0 })
    expect(await request('getGroupMemberCounts', { chatroomIds: [unknown] })).toEqual({ success: true, map: {} })
    expect(await request('getGroupNicknames', { chatroomId: unknown })).toEqual({ success: true, nicknames: {} })
    expect(await request('getChatRoomExtBuffer', { chatroomId: unknown })).toEqual({ success: true })
  })

  it('keeps requested status keys in request order after deduplication', async () => {
    const result = await request('getContactStatus', { usernames: [ALICE, ALICE, '', 'wxid_fixture_missing'] })
    expect(result.rawKeys).toEqual([ALICE, '', 'wxid_fixture_missing'])
    expect(result.map).toEqual({
      [ALICE]: { isFolded: false, isMuted: false },
      '': { isFolded: false, isMuted: false },
      wxid_fixture_missing: { isFolded: false, isMuted: false },
    })
  })
})

describe('group membership', () => {
  it('lists the members of a group in membership order', async () => {
    expect(await request('getGroupMembers', { chatroomId: GROUP })).toEqual({
      success: true,
      members: [
        { username: OWNER, avatarUrl: '' },
        { username: ALICE, avatarUrl: '' },
        { username: BOB, avatarUrl: '' },
        { username: CAROL, avatarUrl: '' },
      ],
    })
    expect(await request('getGroupMemberCount', { chatroomId: GROUP })).toEqual({ success: true, count: 4 })
    expect(await request('getGroupMemberCounts', { chatroomIds: [GROUP, GROUP] }))
      .toEqual({ success: true, map: { [GROUP]: 4 } })
    expect(await request('getGroupNicknames', { chatroomId: GROUP }))
      .toEqual({ success: true, nicknames: {} })
  })

  it('counts contact types from the contact table', async () => {
    expect(await request('getContactTypeCounts')).toEqual({
      success: true,
      counts: { private: 3, group: 1, official: 0, former_friend: 0, blocked: 0 },
    })
  })
})

describe('contact flags and group names', () => {
  it('reads folded and muted flags and group nicknames stored in buffers', async () => {
    const varint = (value: number) => Buffer.from(value < 128 ? [value] : [0x80 | (value & 0x7f), value >> 7])
    const member = (username: string, nickname: string) => Buffer.concat([
      Buffer.from([0x0a]), varint(Buffer.byteLength(username)), Buffer.from(username),
      Buffer.from([0x12]), varint(Buffer.byteLength(nickname)), Buffer.from(nickname),
    ])
    const extBuffer = Buffer.concat([
      Buffer.from([0x0a]), varint(member(ALICE, 'Alice In Group').length), member(ALICE, 'Alice In Group'),
    ])

    const db = openContactDb()
    try {
      db.prepare('UPDATE contact SET flag = ?, extra_buffer = ? WHERE username = ?')
        .run(0x10000003, Buffer.from([0x60, 0x01]), ALICE)
      db.prepare('UPDATE contact SET nick_name = ? WHERE username = ?').run('', GROUP)
      db.prepare('UPDATE chat_room SET ext_buffer = ? WHERE username = ?').run(extBuffer, GROUP)
    } finally {
      db.close()
    }

    const status = await request('getContactStatus', { usernames: [ALICE, BOB] })
    expect(status.map[ALICE]).toEqual({ isFolded: true, isMuted: true })
    expect(status.map[BOB]).toEqual({ isFolded: false, isMuted: false })

    expect(await request('getGroupNicknames', { chatroomId: GROUP }))
      .toEqual({ success: true, nicknames: { [ALICE]: 'Alice In Group' } })
    expect((await request('getChatRoomExtBuffer', { chatroomId: GROUP })).extBuffer).toBe(extBuffer.toString('hex'))

    expect(await request('getDisplayNames', { usernames: [GROUP] }))
      .toEqual({ success: true, map: { [GROUP]: 'Fixture Owner、Alice (Garden)、Bob Li、Carol Lin' } })
  })
})
