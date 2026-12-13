import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ShadowHostClient, engineMode, type HostClient } from './engineHostClient'

/** A host that answers each request with a fixed result per type. */
class FakeHost extends EventEmitter implements HostClient {
  readonly received: Array<{ id: number; type: string }> = []
  constructor(private readonly answer: (type: string) => unknown) { super() }
  postMessage(message: { id: number; type: string }): boolean {
    this.received.push(message)
    queueMicrotask(() => this.emit('message', { id: message.id, result: this.answer(message.type) }))
    return true
  }
  killNow(): void {}
  async terminate(): Promise<void> {}
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('engine selection', () => {
  afterEach(() => { delete process.env.WEPORT_ENGINE })

  it('defaults to the legacy engine and accepts v2 and shadow', () => {
    expect(engineMode()).toBe('legacy')
    process.env.WEPORT_ENGINE = ' V2 '
    expect(engineMode()).toBe('v2')
    process.env.WEPORT_ENGINE = 'shadow'
    expect(engineMode()).toBe('shadow')
    process.env.WEPORT_ENGINE = 'other'
    expect(engineMode()).toBe('legacy')
  })
})

describe('shadow host', () => {
  it('answers from the legacy host and compares read results regardless of key order', async () => {
    const legacy = new FakeHost(() => ({ success: true, a: 1, b: [1, 2] }))
    const v2 = new FakeHost(() => ({ b: [1, 2], success: true, a: 1 }))
    const shadow = new ShadowHostClient(legacy, v2)
    const replies: unknown[] = []
    shadow.on('message', (message) => replies.push(message))

    shadow.postMessage({ id: 1, type: 'getSessions', payload: {} })
    await settle()

    expect(replies).toEqual([{ id: 1, result: { success: true, a: 1, b: [1, 2] } }])
    expect(shadow.tally.get('getSessions')).toMatchObject({ compared: 1, differed: 0 })
  })

  it('counts a differing result and logs only the request type', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const shadow = new ShadowHostClient(new FakeHost(() => ({ n: 1 })), new FakeHost(() => ({ n: 2 })))
    shadow.postMessage({ id: 7, type: 'getContact', payload: { username: 'private-name' } })
    await settle()
    expect(shadow.tally.get('getContact')).toMatchObject({ compared: 1, differed: 1 })
    expect(warn.mock.calls.flat().join(' ')).toContain('getContact differs')
    expect(warn.mock.calls.flat().join(' ')).not.toContain('private-name')
    warn.mockRestore()
  })

  it('never sends writes, cursors or free SQL to the shadow engine', async () => {
    const legacy = new FakeHost(() => ({ success: true }))
    const v2 = new FakeHost(() => ({ success: true }))
    const shadow = new ShadowHostClient(legacy, v2)
    const types = ['deleteMessage', 'updateMessage', 'installMessageAntiRevokeTriggers', 'execQuery', 'openMessageCursor', 'markAllSessionsRead', 'verifyUser']
    types.forEach((type, index) => shadow.postMessage({ id: index + 1, type, payload: {} }))
    await settle()
    expect(legacy.received.map((m) => m.type)).toEqual(types)
    expect(v2.received).toEqual([])
  })
})
