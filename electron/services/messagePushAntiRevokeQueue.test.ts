import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  autoEnabled: true,
  optOuts: {} as Record<string, string[]>,
  sessions: [] as Array<{ username: string; lastTimestamp?: number }>,
  connects: [] as boolean[],
  context: { identity: 'account-a', generation: 0 },
  checkGate: null as null | (() => Promise<any>),
  installGate: null as null | (() => Promise<void>),
  installStarted: null as null | (() => void),
  nativeWrites: [] as Array<{ account: string; sessionId: string }>,
}))

vi.mock('./config', () => ({
  ConfigService: {
    getInstance: () => ({
      getCacheBasePath: () => '.',
      getMyWxidCleaned: () => 'me',
      get: (key: string) => key === 'antiRevokeAutoApplyNewGroups' ? state.autoEnabled : key === 'antiRevokeOptOuts' ? state.optOuts : key === 'decryptKey' ? 'a'.repeat(64) : false,
    }),
  },
}))

vi.mock('./chatService', () => ({
  chatService: {
    captureAntiRevokeContext: vi.fn(() => ({ ...state.context })),
    isAntiRevokeContextCurrent: vi.fn((context: { identity: string; generation: number }) =>
      context.identity === state.context.identity && context.generation === state.context.generation
    ),
    checkAntiRevokeTriggers: vi.fn(async () => state.checkGate
      ? state.checkGate()
      : { success: true, rows: [{ sessionId: 'new@chatroom', success: true, installed: false }] }),
    installAntiRevokeTriggers: vi.fn(async (
      sessionIds: string[],
      _context: { identity: string; generation: number },
      shouldContinue: () => boolean
    ) => {
      state.installStarted?.()
      if (state.installGate) await state.installGate()
      if (!shouldContinue()) return { success: false, error: 'stale auto-install lease' }
      state.nativeWrites.push(...sessionIds.map((sessionId) => ({ account: state.context.identity, sessionId })))
      return { success: true, rows: sessionIds.map((sessionId) => ({ sessionId, success: true })) }
    }),
    isReadOnlySnapshot: () => false,
    close: vi.fn(),
    connect: vi.fn(async () => ({ success: state.connects.shift() ?? true })),
    getSessions: vi.fn(async () => ({ success: true, sessions: state.sessions })),
  },
}))

vi.mock('./wcdbService', () => ({ wcdbService: {} }))
vi.mock('./avatarCacheService', () => ({ avatarCacheService: {} }))

import { chatService } from './chatService'
import { MessagePushService } from './messagePushService'
import { readAntiRevokeOptOuts, recordAntiRevokeChoice } from './antiRevokeOptOut'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function createService() {
  const service = new MessagePushService()
  ;(service as any).started = true
  ;(service as any).pendingAntiRevokeSessionIds.add('new@chatroom')
  return service
}

describe('automatic anti-revoke queue guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(chatService.checkAntiRevokeTriggers).mockImplementation(async () => state.checkGate
      ? state.checkGate()
      : { success: true, rows: [{ sessionId: 'new@chatroom', success: true, installed: false }] })
    state.autoEnabled = true
    state.context = { identity: 'account-a', generation: 0 }
    state.checkGate = null
    state.installGate = null
    state.installStarted = null
    state.nativeWrites = []
    state.optOuts = {}
    state.connects = []
    state.sessions = [{ username: 'new@chatroom' }, { username: 'protected@chatroom' }]
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('checks existing groups on startup and installs only missing triggers', async () => {
    vi.useFakeTimers()
    state.checkGate = async () => ({ success: true, rows: [
      { sessionId: 'new@chatroom', success: true, installed: false },
      { sessionId: 'protected@chatroom', success: true, installed: true },
    ] })
    const service = new MessagePushService()
    try {
      service.start()
      await vi.advanceTimersByTimeAsync(2000)
      expect(chatService.checkAntiRevokeTriggers).toHaveBeenCalledWith(
        ['new@chatroom', 'protected@chatroom'], expect.anything()
      )
      expect(state.nativeWrites).toEqual([{ account: 'account-a', sessionId: 'new@chatroom' }])
    } finally {
      service.stop()
    }
  })

  it('does not install when the opt-in is disabled while a status check is pending', async () => {
    const gate = deferred<any>()
    state.checkGate = () => gate.promise
    const service = createService()
    const flush = (service as any).flushAntiRevokeAutoQueue() as Promise<void>

    expect(chatService.checkAntiRevokeTriggers).toHaveBeenCalledOnce()
    state.autoEnabled = false
    await service.handleConfigChanged('antiRevokeAutoApplyNewGroups')
    gate.resolve({ success: true, rows: [{ sessionId: 'new@chatroom', success: true, installed: false }] })
    await flush

    expect(chatService.installAntiRevokeTriggers).not.toHaveBeenCalled()
    expect(state.nativeWrites).toEqual([])
  })

  it('does not write captured IDs into a new account if the account changes during install preparation', async () => {
    const gate = deferred<void>()
    const started = deferred<void>()
    state.installGate = () => gate.promise
    state.installStarted = () => started.resolve()
    const service = createService()
    const flush = (service as any).flushAntiRevokeAutoQueue() as Promise<void>
    await started.promise

    state.context = { identity: 'account-b', generation: 1 }
    gate.resolve()
    await flush

    expect(chatService.installAntiRevokeTriggers).toHaveBeenCalledWith(
      ['new@chatroom'],
      { identity: 'account-a', generation: 0 },
      expect.any(Function)
    )
    expect(state.nativeWrites).toEqual([])
  })

  const missing = async (ids: string[]) => ({ success: true, rows: ids.map((sessionId) => ({ sessionId, success: true, installed: false })) })
  const run = async (body: (service: MessagePushService) => Promise<void>) => {
    vi.useFakeTimers()
    const service = new MessagePushService()
    try { service.start(); await body(service) } finally { service.stop() }
  }

  it('protects contacts as well as groups, but not service accounts or sessions turned off by hand', async () => {
    state.sessions = [{ username: 'wxid_friend' }, { username: 'g@chatroom' }, { username: 'gh_service' }, { username: 'wxid_off' }]
    state.optOuts = { me: ['wxid_off'], other: ['wxid_friend'] }
    vi.mocked(chatService.checkAntiRevokeTriggers).mockImplementation(missing as any)
    await run(async (service) => {
      const installed: string[][] = []
      service.onAntiRevokeInstalled((ids) => installed.push(ids))
      await vi.advanceTimersByTimeAsync(2000)
      expect(state.nativeWrites.map((row) => row.sessionId)).toEqual(['wxid_friend', 'g@chatroom'])
      expect(installed).toEqual([['wxid_friend', 'g@chatroom']])
    })
  })

  it('protects a chat that first appears while running and does not recheck settled chats', async () => {
    state.sessions = [{ username: 'wxid_a' }]
    vi.mocked(chatService.checkAntiRevokeTriggers).mockImplementation(missing as any)
    await run(async () => {
      await vi.advanceTimersByTimeAsync(2000)
      state.sessions = [{ username: 'wxid_a', lastTimestamp: 9e9 }, { username: 'wxid_b', lastTimestamp: 9e9 }]
      await vi.advanceTimersByTimeAsync(33_000)
      expect(state.nativeWrites.map((row) => row.sessionId)).toEqual(['wxid_a', 'wxid_b'])
    })
  })

  it('tries an unprepared chat again after new activity once retries ran out', async () => {
    let ready = false
    state.sessions = [{ username: 'wxid_a', lastTimestamp: 100 }]
    vi.mocked(chatService.checkAntiRevokeTriggers).mockImplementation(async (ids) => ready
      ? missing(ids) as any
      : { success: false, rows: ids.map((sessionId) => ({ sessionId, success: false, error: 'no message table' })) })
    await run(async () => {
      await vi.advanceTimersByTimeAsync(180_000)
      ready = true
      const checks = vi.mocked(chatService.checkAntiRevokeTriggers).mock.calls.length
      await vi.advanceTimersByTimeAsync(120_000)
      expect(vi.mocked(chatService.checkAntiRevokeTriggers).mock.calls.length).toBe(checks)
      state.sessions = [{ username: 'wxid_a', lastTimestamp: 200 }]
      await vi.advanceTimersByTimeAsync(33_000)
      expect(state.nativeWrites.map((row) => row.sessionId)).toEqual(['wxid_a'])
    })
  })

  it('recovers when the first connection fails', async () => {
    state.connects = [false]
    state.sessions = [{ username: 'wxid_a' }]
    vi.mocked(chatService.checkAntiRevokeTriggers).mockImplementation(missing as any)
    await run(async () => {
      await vi.advanceTimersByTimeAsync(33_000)
      expect(state.nativeWrites.map((row) => row.sessionId)).toEqual(['wxid_a'])
    })
  })

  it('remembers confirmed manual choices per account', () => {
    let saved: Record<string, string[]> = { other: ['x'] }
    const store = { getMyWxidCleaned: () => 'me', get: () => saved, set: (_key: string, value: Record<string, string[]>) => { saved = value } }
    recordAntiRevokeChoice(store, 'me', [{ sessionId: 'a', success: true }, { sessionId: 'b', success: false }], true)
    expect([...readAntiRevokeOptOuts(store)]).toEqual(['a'])
    recordAntiRevokeChoice(store, 'me', [{ sessionId: 'a', success: true }], false)
    expect(saved).toEqual({ other: ['x'], me: [] })
  })
})
