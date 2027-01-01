import { createHash } from 'crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PrivacyLockAccount } from './config'
import { filterSearchHits, guardWorkerCall, installChatServiceGuards, PrivacyLockService, runAsOwner } from './privacyLockService'

function memoryLocks() {
  let data: Record<string, PrivacyLockAccount> = {}
  return new PrivacyLockService({ read: () => data, write: (value) => { data = value }, accountId: () => 'me' })
}

describe('privacy lock store', () => {
  it('locks and unlocks chats and messages per account', () => {
    const locks = memoryLocks()
    expect(locks.hasAnyLock()).toBe(false)
    locks.lockSessions([{ id: 'secret@chatroom', name: 'Secret group' }])
    expect(locks.isSessionLocked('secret@chatroom')).toBe(true)
    expect(locks.lockMessages('friend', [{ localId: '7', createTime: 1700000000, serverId: '99' }, { localId: 'x', createTime: 1 }])).toBe(1)
    expect(locks.isMessageLocked('friend', { localId: 7, createTime: 1700000000 })).toBe(true)
    expect(locks.isMessageLocked('friend', { localId: 7, createTime: 1700000000000 })).toBe(true)
    expect(locks.isMessageLocked('friend', { localId: 8, createTime: 1, serverId: '99' })).toBe(true)
    expect(locks.list().sessions).toEqual([expect.objectContaining({ id: 'secret@chatroom', name: 'Secret group' })])
    expect(locks.list().messages).toEqual([expect.objectContaining({ sessionId: 'friend', count: 1 })])
    locks.unlockMessages('friend')
    locks.unlockSessions(['secret@chatroom'])
    expect(locks.hasAnyLock()).toBe(false)
  })
})

describe('database guard', () => {
  let locks: PrivacyLockService
  beforeEach(() => {
    locks = memoryLocks()
    locks.lockSessions([{ id: 'secret' }])
    locks.lockMessages('friend', [{ localId: 2, createTime: 200 }])
  })

  it('refuses reads of a locked chat before reaching the database', async () => {
    const invoke = vi.fn()
    expect(await guardWorkerCall(locks, 'openMessageCursor', { sessionId: 'secret' }, invoke)).toMatchObject({ success: false })
    expect(await guardWorkerCall(locks, 'getGroupStats', { chatroomId: 'secret' }, invoke)).toMatchObject({ success: false })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('drops locked messages from cursor batches by remembering the cursor owner', async () => {
    await guardWorkerCall(locks, 'openMessageCursor', { sessionId: 'friend' }, async () => ({ success: true, cursor: 5 }))
    const batch: any = await guardWorkerCall(locks, 'fetchMessageBatch', { cursor: 5 }, async () => ({
      success: true, rows: [{ local_id: 1, create_time: 100 }, { local_id: 2, create_time: 200 }],
    }))
    expect(batch.rows).toEqual([{ local_id: 1, create_time: 100 }])
  })

  it('removes locked chats from session lists and aggregate inputs', async () => {
    const sessions: any = await guardWorkerCall(locks, 'getSessions', {}, async () => ({ success: true, sessions: [{ username: 'secret' }, { username: 'friend' }] }))
    expect(sessions.sessions).toEqual([{ username: 'friend' }])
    const invoke = vi.fn(async (payload: any) => ({ success: true, data: payload.sessionIds }))
    const stats: any = await guardWorkerCall(locks, 'getAggregateStats', { sessionIds: ['secret', 'friend'] }, invoke)
    expect(stats.data).toEqual(['friend'])
    expect(await guardWorkerCall(locks, 'getAggregateStats', { sessionIds: ['secret'] }, invoke)).toMatchObject({ success: false })
  })

  it('rechecks cursors opened before the first lock, including projected analytics batches', async () => {
    const fresh = memoryLocks()
    await guardWorkerCall(fresh, 'openMessageCursor', { sessionId: 'room' }, async () => ({ cursor: 42 }))
    fresh.lockMessages('room', [{ localId: 1, createTime: 100 }])
    const query = vi.fn(async () => ({ rows: [{ local_id: 1, create_time: 100, content: 'private' }] }))
    const args = { cursor: 42, analyticsProjection: 'words' }
    expect((await guardWorkerCall(fresh, 'fetchMessageBatch', args, query)).rows).toEqual([])
    fresh.lockSessions([{ id: 'room' }])
    expect(await guardWorkerCall(fresh, 'fetchMessageBatch', args, query)).toMatchObject({ success: false })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('redacts locked previews, media streams and cached media without changing visible row indices', async () => {
    const preview = { username: 'friend', summary: 'private', lastTimestamp: 200 }
    const sessions = await guardWorkerCall(locks, 'getSessions', {}, async () => ({ success: true, sessions: [preview] }))
    expect(sessions.sessions[0].summary).toBe('')
    expect(preview.summary).toBe('private')
    const items = [{ sessionId: 'secret' }, { sessionId: 'friend', localId: 2, createTime: 200 }]
    expect((await guardWorkerCall(locks, 'getMediaStream', {}, async () => ({ items }))).items).toEqual([])
    const requests = ['secret', 'other'].map(session_id => ({ session_id, local_id: 1, create_time: 10 }))
    const batch = await guardWorkerCall(locks, 'getVoiceDataBatch', { requests }, async p => {
      expect(p.requests).toEqual([requests[1]])
      return { rows: [{ index: 0 }] }
    })
    expect(batch.rows[0].index).toBe(1)
    const chat = { getImageData: vi.fn(), getVoiceTranscript: vi.fn() }
    installChatServiceGuards(chat, locks)
    expect(await chat.getImageData('friend', '2')).toMatchObject({ success: false })
    expect(await chat.getVoiceTranscript('friend', '2', 200)).toMatchObject({ success: false })
  })

  it('filters mixed held messages and prevents raw vault reads', async () => {
    const safe = { session_id: 'friend', local_id: 3, create_time: 201 }
    const rows = [{ session_id: 'secret' }, { session_id: 'friend', local_id: 2, create_time: 200 }, safe]
    const result = await guardWorkerCall(locks, 'readSoftBlockMessages', {}, async () => ({ success: true, rows }))
    expect(result).toEqual({ success: true, rows: [safe] })
    expect(await guardWorkerCall(locks, 'execQuery', { sql: 'SELECT * FROM _weport_soft_block_vault_abc' },
      async () => ({ success: true, rows }))).toMatchObject({ success: false })
  })

  it('filters raw content rows by table even when there is no session column', async () => {
    const table = 'Msg_' + createHash('md5').update('friend').digest('hex')
    const rows = [{ local_id: 2, create_time: 200, message_content: 'private' }]
    const result = await guardWorkerCall(locks, 'execQuery', { sql: 'SELECT * FROM ' + table }, async () => ({ rows }))
    expect(result.rows).toEqual([])
  })

  it('rejects raw SQL that names a locked chat table', async () => {
    const table = `Msg_${createHash('md5').update('secret').digest('hex')}`
    const invoke = vi.fn()
    expect(await guardWorkerCall(locks, 'execQuery', { sql: `SELECT * FROM ${table}` }, invoke)).toMatchObject({ success: false })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('lets the owner read locked chats but still hides them from session lists', async () => {
    const invoke = vi.fn(async () => ({ success: true, cursor: 1 }))
    await runAsOwner(() => guardWorkerCall(locks, 'openMessageCursor', { sessionId: 'secret' }, invoke))
    expect(invoke).toHaveBeenCalled()
    const sessions: any = await runAsOwner(() => guardWorkerCall(locks, 'getSessions', {}, async () => ({ success: true, sessions: [{ username: 'secret' }] })))
    expect(sessions.sessions).toEqual([])
  })
})

describe('chatService guard', () => {
  function fakeChat() {
    return {
      getSessions: vi.fn(async () => ({ success: true, sessions: [{ username: 'secret' }, { username: 'friend' }] })),
      getMessages: vi.fn(async (sessionId: string) => ({ success: true, messages: [
        { localId: 1, createTime: 100, sessionId }, { localId: 2, createTime: 200, sessionId },
      ] })),
      getMessageByIdentity: vi.fn(async (_identity?: unknown) => ({ success: true, message: { localId: 2, createTime: 200 } })),
    }
  }
  let locks: PrivacyLockService
  beforeEach(() => {
    locks = memoryLocks()
    locks.lockSessions([{ id: 'secret' }])
    locks.lockMessages('friend', [{ localId: 2, createTime: 200 }])
  })

  it('drops locked messages and chats for every reader except the owner', async () => {
    const chat = fakeChat()
    installChatServiceGuards(chat, locks)
    expect((await chat.getSessions()).sessions).toEqual([{ username: 'friend' }])
    expect((await chat.getMessages('friend')).messages.map((m: any) => m.localId)).toEqual([1])
    expect(await chat.getMessages('secret')).toMatchObject({ success: false })
    expect(await chat.getMessageByIdentity({ sessionId: 'friend', localId: 2, ts: 200 })).toMatchObject({ success: false })
  })

  it('marks locked messages for the owner instead of dropping them', async () => {
    const chat = fakeChat()
    installChatServiceGuards(chat, locks)
    const page = await runAsOwner(() => chat.getMessages('friend'))
    expect(page.messages).toEqual([
      { localId: 1, createTime: 100, sessionId: 'friend' },
      { localId: 2, createTime: 200, sessionId: 'friend', privacyLocked: true },
    ])
    expect((await runAsOwner(() => chat.getSessions())).sessions).toEqual([{ username: 'friend' }])
  })
})

describe('search hits', () => {
  it('never returns locked chats or messages', () => {
    const locks = memoryLocks()
    locks.lockSessions([{ id: 'secret' }])
    locks.lockMessages('friend', [{ localId: 2, createTime: 200, serverId: '900' }])
    const hits = [
      { sessionId: 'secret', localId: '1', ts: 100000 },
      { sessionId: 'friend', localId: '2', ts: 200000 },
      { sessionId: 'friend', localId: '900', ts: 999000, idKind: 'server' },
      { sessionId: 'friend', localId: '3', ts: 300000 },
    ]
    expect(filterSearchHits(locks, hits)).toEqual([{ sessionId: 'friend', localId: '3', ts: 300000 }])
  })
})
