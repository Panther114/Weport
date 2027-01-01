import { describe, expect, it, vi } from 'vitest'
import { mergeReaderPage, SoftBlockService, type SoftBlockServiceOptions } from './softBlockService'

function fixture(overrides: Partial<SoftBlockServiceOptions> = {}) {
  const config = {
    store: {} as Record<string, unknown>,
    account: 'acc_a',
    get(key: string) { return this.store[key] },
    set(key: string, value: unknown) { this.store[key] = value },
    getMyWxidCleaned() { return this.account },
  }
  const sessions = [
    { username: 'wxid_alice', displayName: 'Alice', lastTimestamp: 300, type: 0, unreadCount: 0, summary: '', sortTimestamp: 300, lastMsgType: 1 },
    { username: 'wxid_bob', displayName: 'Bob', lastTimestamp: 200, type: 0, unreadCount: 0, summary: '', sortTimestamp: 200, lastMsgType: 1 },
    { username: '123@chatroom', displayName: 'Project', lastTimestamp: 100, type: 0, unreadCount: 0, summary: '', sortTimestamp: 100, lastMsgType: 1 },
    { username: 'gh_service', displayName: 'Service', lastTimestamp: 50, type: 0, unreadCount: 0, summary: '', sortTimestamp: 50, lastMsgType: 1 },
  ]
  const calls: Record<string, any[]> = { apply: [], inspect: [], remove: [], enrich: [] }
  const options: SoftBlockServiceOptions = {
    config: config as any,
    invalidate: async () => undefined,
    connect: async () => ({ success: true }),
    getSessions: async () => ({ success: true, sessions: sessions as any }),
    enrich: async (ids) => { calls.enrich.push(ids); return { success: true, contacts: {} } },
    apply: async (request) => {
      calls.apply.push(request)
      return {
        success: true, targetUsername: request.targetUsername, installed: true, capturedCount: 0,
        tableCount: 2, sessionCount: 2, groupCount: 1,
        coverage: [
          { sessionId: request.targetUsername, dbPath: 'm0', tableName: 'Msg_direct', mode: 'direct' as const, targetLocalId: 1 },
          { sessionId: '123@chatroom', dbPath: 'm0', tableName: 'Msg_group', mode: 'group' as const, targetLocalId: 1 },
        ],
      }
    },
    inspect: async (request) => {
      calls.inspect.push(request)
      return {
        success: true,
        statuses: request.targets.map((target) => ({
          targetUsername: target, installed: true, capturedCount: 7, tableCount: 2, sessionCount: 2, groupCount: 1,
          directCovered: true, warnings: [],
        })),
      }
    },
    remove: async (request) => {
      calls.remove.push(request)
      return { success: true, targetUsername: request.targetUsername, restoredCount: 7, warnings: [] }
    },
    ...overrides,
  }
  return { service: new SoftBlockService(options), config, calls }
}

describe('SoftBlockService', () => {
  it('lists private and group candidates, excluding official sessions', async () => {
    const { service } = fixture()
    const state = await service.getState()
    expect(state.success).toBe(true)
    expect(state.candidates.map((item) => [item.username, item.kind])).toEqual([
      ['wxid_alice', 'private'], ['wxid_bob', 'private'], ['123@chatroom', 'group'],
    ])
    expect(state.rules).toEqual([])
  })

  it('enables a contact, persists it under the current account and repairs/inspects all rules', async () => {
    const { service, config, calls } = fixture()
    const result = await service.enable('wxid_alice')
    expect(result.success).toBe(true)
    expect(calls.apply).toHaveLength(1)
    expect(calls.apply[0].targetUsername).toBe('wxid_alice')
    expect(calls.apply[0].sessionIds).toEqual(['wxid_alice', 'wxid_bob', '123@chatroom'])
    expect(calls.inspect).toHaveLength(1)
    expect(calls.inspect[0]).toMatchObject({ targets: ['wxid_alice'], repair: true })
    expect(config.store.softBlockedUsers).toMatchObject({
      acc_a: { wxid_alice: { displayName: 'Alice' } },
    })
    expect(result.state?.rules[0]).toMatchObject({ targetUsername: 'wxid_alice', capturedCount: 7, installed: true, directCovered: true })
    expect(service.isBlocked('wxid_alice')).toBe(true)
    expect(service.isBlocked('wxid_alice', 'acc_b')).toBe(false)
  })

  it('keeps the preferred display name for targets outside the private session list', async () => {
    const { service, config } = fixture()
    const result = await service.enable('wxid_from_group', '  群里的昵称  ')
    expect(result.success).toBe(true)
    expect(config.store.softBlockedUsers).toMatchObject({
      acc_a: { wxid_from_group: { displayName: '群里的昵称' } },
    })
    expect(result.state?.rules[0]).toMatchObject({ targetUsername: 'wxid_from_group', displayName: '群里的昵称' })
  })

  it('cleans up a failed first-time enable and does not persist the rule', async () => {
    const { service, config, calls } = fixture({
      apply: async (request) => {
        calls.apply.push(request)
        return { success: false, targetUsername: request.targetUsername, error: 'boom' }
      },
      remove: async (request) => {
        calls.remove.push(request)
        return { success: true, targetUsername: request.targetUsername, warnings: [] }
      },
    })
    const result = await service.enable('wxid_alice')
    expect(result).toMatchObject({ success: false, error: 'boom' })
    expect(calls.remove).toHaveLength(1)
    expect(calls.remove[0]).toMatchObject({ targetUsername: 'wxid_alice' })
    expect(config.store.softBlockedUsers).toBeUndefined()
  })

  it('does not delete existing triggers when repairing a saved rule fails', async () => {
    const { service, config, calls } = fixture({
      apply: async (request) => {
        calls.apply.push(request)
        return { success: false, targetUsername: request.targetUsername, error: 'no shard' }
      },
      remove: async (request) => {
        calls.remove.push(request)
        return { success: true, targetUsername: request.targetUsername, warnings: [] }
      },
    })
    config.store.softBlockedUsers = { acc_a: { wxid_alice: { displayName: 'Alice', blockedAt: 1 } } }
    const result = await service.enable('wxid_alice')
    expect(result.success).toBe(false)
    expect(calls.remove).toHaveLength(0)
    expect(config.store.softBlockedUsers).toEqual({ acc_a: { wxid_alice: { displayName: 'Alice', blockedAt: 1 } } })
  })

  it('removes a rule on disable and reports automatic restoration', async () => {
    const { service, config, calls } = fixture()
    config.store.softBlockedUsers = { acc_a: { wxid_alice: { displayName: 'Alice', blockedAt: 1 } } }
    const result = await service.disable('wxid_alice')
    expect(result).toMatchObject({ success: true, restoredCount: 7 })
    expect(calls.remove[0]).toMatchObject({ targetUsername: 'wxid_alice' })
    expect(calls.remove[0]).not.toHaveProperty('sessionIds')
    expect(config.store.softBlockedUsers).toEqual({})
    expect(result.state?.rules).toEqual([])
  })

  it('keeps the rule when removal fails so the user can retry', async () => {
    const { service, config } = fixture({
      remove: async (request) => ({ success: false, targetUsername: request.targetUsername, error: 'locked' }),
    })
    config.store.softBlockedUsers = { acc_a: { wxid_alice: { displayName: 'Alice', blockedAt: 1 } } }
    const result = await service.disable('wxid_alice')
    expect(result).toMatchObject({ success: false, error: 'locked' })
    expect(config.store.softBlockedUsers).toEqual({ acc_a: { wxid_alice: { displayName: 'Alice', blockedAt: 1 } } })
  })

  it('ignores unsupported targets and skips startup repair when no rules exist', async () => {
    const { service, calls } = fixture()
    expect((await service.enable('123@chatroom')).success).toBe(false)
    expect((await service.enable('gh_service')).success).toBe(false)
    expect(calls.apply).toHaveLength(0)
    await service.reconcileOnStartup()
    expect(calls.inspect).toHaveLength(0)
  })

  it('reconciles saved rules on startup', async () => {
    const { service, config, calls } = fixture()
    config.store.softBlockedUsers = { acc_a: { wxid_alice: { displayName: 'Alice', blockedAt: 1 } } }
    await service.reconcileOnStartup()
    expect(calls.inspect).toHaveLength(1)
    expect(calls.inspect[0].targets).toEqual(['wxid_alice'])
  })
})

it('paginates mixed history without advancing the raw engine offset for a partial live page', () => {
  const rows = (...times: number[]) => times.map(createTime => ({ createTime })) as any
  const live = { messages: rows(2, 5), nextOffset: 4, hasMore: true }
  const first = mergeReaderPage(live, { messages: rows(6, 4), hasMore: true }, 0, 2, 0, 0)
  expect(first).toMatchObject({ messages: rows(5, 6), nextOffset: 0, vaultCursor: { skip: 1, saved: 1 } })
  const second = mergeReaderPage(live, { messages: rows(4, 1) }, 0, 2, 1, 1)
  expect(second).toMatchObject({ messages: rows(2, 4), nextOffset: 4, vaultCursor: { skip: 0, saved: 2 } })
  expect(mergeReaderPage({ messages: [] }, { messages: rows(1) }, 4, 2, 2, 0)).toMatchObject({ messages: rows(1), hasMore: false })
})
