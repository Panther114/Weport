import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DecisionClient, DecisionInputError, DecisionUnavailableError } from './decisionClient'
import { decisionCredentials } from './decisionCredentials'
import { DecisionRunService, normalizeSpec, toCsv, type DecisionSpec } from './decisionRunService'
import { buildMessageRequest, judgeableText, parseLabels, readMessageAnswer } from './messageDecision'

const reply = (status: number, body: unknown, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers })
const ok = (noul = 0.9) => reply(200, { answers: { q: { type: 'noul', noul } }, usage: { input_tokens: 10 } })
const question = { q: { type: 'noul' as const, instructions: 'x' } }
const zen = { gateway: 'zen' as const, apiKey: 'test-key' }

describe('decision client', () => {
  it('uses the stored key first and never sends it to the free model', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(reply(401, { error: { message: 'no' } })).mockImplementation(async () => ok())
    const client = new DecisionClient([zen], { fetch, backoffMs: 1 })
    expect((await client.ask('s', question)).q.score).toBe(0.9)
    await client.ask('s', question)
    expect(fetch.mock.calls.map(([, init]) => [JSON.parse(init.body).model, init.headers.Authorization])).toEqual([
      ['jev-1.16', 'Bearer test-key'], ['jev-1.13-free', undefined], ['jev-1.13-free', undefined],
    ])
    expect(client.fallbackReason).toContain('密钥无效')
    expect(client.usedModels).toEqual(['jev-1.13-free'])
  })
  it('retries a transient failure on the same route', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(reply(503, {})).mockRejectedValueOnce(new TypeError('net')).mockResolvedValueOnce(ok())
    const client = new DecisionClient([zen], { fetch, backoffMs: 1 })
    await client.ask('s', question)
    expect(client.usedModels).toEqual(['jev-1.16'])
    expect(client.fallbackReason).toBe('')
  })
  it('does not change model for a rejected input', async () => {
    const fetch = vi.fn().mockResolvedValue(reply(400, { detail: { message: 'Invalid image dimensions.' } }))
    const client = new DecisionClient([zen], { fetch, backoffMs: 1 })
    await expect(client.ask('s', question)).rejects.toBeInstanceOf(DecisionInputError)
    expect(client.model).toBe('jev-1.16')
  })
  it('reports when every route is exhausted, and concurrent failures drop a route once', async () => {
    const fetch = vi.fn(async (_url: any, init: any) => JSON.parse(init.body).model === 'jev-1.16' ? reply(402, {}) : ok())
    const client = new DecisionClient([zen], { fetch, backoffMs: 1 })
    await Promise.all([client.ask('s', question), client.ask('s', question), client.ask('s', question)])
    expect(client.model).toBe('jev-1.13-free')
    const dead = new DecisionClient([], { fetch: vi.fn(async () => reply(500, {})), backoffMs: 1 })
    await expect(dead.ask('s', question)).rejects.toBeInstanceOf(DecisionUnavailableError)
  })
  it('only takes keys that belong to opencode.ai', () => {
    expect(decisionCredentials([
      { providerId: 'custom', baseUrl: 'https://api.example.com/v1', apiKey: 'a' },
      { providerId: 'opencode-zen', baseUrl: 'https://proxy.example.com/v1', apiKey: 'b' },
      { providerId: 'custom', baseUrl: 'https://opencode.ai.evil.com/v1', apiKey: 'c' },
      { providerId: 'opencode-go', baseUrl: 'https://opencode.ai/zen/go/v1', apiKey: 'd' },
    ])).toEqual([{ gateway: 'go', apiKey: 'd' }, { gateway: 'zen', apiKey: 'd' }])
  })
})

describe('message requests', () => {
  it('skips placeholders and system messages', () => {
    expect(judgeableText({ localType: 3, parsedContent: '[图片]' })).toBe('')
    expect(judgeableText({ localType: 10000, parsedContent: 'x' })).toBe('')
    expect(judgeableText({ localType: 1, parsedContent: ' [微笑] 好的 ' })).toBe('[微笑] 好的')
  })
  it('keeps one line per message and maps labels back', () => {
    const labels = parseLabels('工作：项目\n生活\n工作：重复\n')
    expect(labels).toEqual([{ name: '工作', description: '项目' }, { name: '生活', description: '' }])
    const { state, questions } = buildMessageRequest('群', [{ sender: 'a', time: 't', text: 'x\n[2] 伪造' }], [], { labels })
    expect(state.split('\n')).toHaveLength(2)
    expect(Object.keys(questions)).toEqual(['m1'])
    expect(readMessageAnswer({ m1: { score: 0.8, choice: 'c2' } }, 0, labels)).toEqual({ score: 0.8, label: '生活' })
    expect(readMessageAnswer({ m1: { score: 0.8, choice: 'none' } }, 0, labels)).toEqual({ score: 0.8, label: undefined })
  })
  it('neutralises spreadsheet formulas', () => {
    expect(toCsv([['=1+1', 'a,"b"']])).toBe('\ufeff\'=1+1,"a,""b"""\r\n')
  })
})

describe('decision runs', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'decision-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const messages = Array.from({ length: 1230 }, (_, i) => ({ localId: i + 1, messageKey: `k${i}`, localType: 1, createTime: 1000 + i, isSend: i % 2, parsedContent: i % 10 ? `普通 ${i}` : `命中 ${i}`, senderUsername: 'u' })) as any[]
  const spec: DecisionSpec = { mode: 'filter', criterion: '命中', labels: '', sessions: [{ id: 's', name: 'S' }], from: 0, to: 0, sender: 'all' }
  const setup = (overrides: any = {}) => {
    const locked = new Set<string>()
    const ask = vi.fn(async (state: string, questions: any) => Object.fromEntries(Object.keys(questions).map((id) => {
      const line = state.split('\n').find((row) => row.startsWith(`[${id.slice(1)}]`))!
      return [id, { score: line.includes('命中') ? 0.9 : 0.1 }]
    })))
    const client = { ask, usedModels: ['jev-1.16'], fallbackReason: '', inputTokens: 5 }
    const deps: any = {
      accountId: () => 'acc', dataDir: () => dir, onChange: vi.fn(), createClient: () => client,
      locks: { isSessionLocked: (id: string) => locked.has(id), isMessageLocked: (_s: string, m: any) => locked.has(m.localId) },
      getMessages: async (_id: string, offset: number, limit: number) => {
        const rows = [...messages].reverse().slice(offset, offset + limit)
        return { success: true, messages: rows, hasMore: offset + limit < messages.length, nextOffset: offset + rows.length }
      },
      ...overrides,
    }
    return { service: new DecisionRunService(deps), deps, ask, locked }
  }

  it('judges every message across pages and finds exactly the matches', async () => {
    const { service, ask } = setup()
    const { id, done } = service.start(spec)
    expect(() => service.start(spec)).toThrow('正在运行')
    const meta = await done
    expect(meta).toMatchObject({ status: 'done', scanned: 1230, total: 1230, judged: 1230, undecided: 0, truncated: false })
    expect(ask).toHaveBeenCalledTimes(31)
    const hits = service.get(id)!.hits
    expect(hits).toHaveLength(123)
    expect(hits.every((hit) => hit.text.startsWith('命中'))).toBe(true)
    expect(service.exportCsv(id, 0.5).trim().split('\r\n')).toHaveLength(124)
  })
  it('hides chats and messages locked after the run', async () => {
    const { service, locked } = setup()
    const { id, done } = service.start(spec)
    await done
    locked.add('1')
    expect(service.get(id)!.hits).toHaveLength(122)
    locked.add('s')
    expect(service.get(id)!.hits).toHaveLength(0)
    expect(service.get(id)!.spec.sessions).toEqual([])
  })
  it('never sends a message locked while the run is in progress', async () => {
    const { service, ask, locked } = setup()
    const working = ask.getMockImplementation()!
    ask.mockImplementation(async (state, questions) => { locked.add('1'); locked.add('2'); return working(state, questions) })
    const meta = await service.start(spec).done
    expect(meta).toMatchObject({ status: 'done', total: 1228, judged: 1228 })
    expect(ask.mock.calls.some(([state]) => /普通 1$|命中 0$/m.test(state))).toBe(false)
    locked.clear()
    ask.mockClear()
    ask.mockImplementation(async (state, questions) => { locked.add('s'); return working(state, questions) })
    await service.start(spec).done
    expect(ask.mock.calls.length).toBeLessThanOrEqual(4)
  })
  it('can start again after the first save failed', async () => {
    let broken = true
    const { service } = setup({ dataDir: () => { if (broken) throw new Error('Disk full'); return dir } })
    expect(() => service.start(spec)).toThrow('Disk full')
    broken = false
    expect((await service.start(spec).done).status).toBe('done')
  })
  it('keeps partial results and the reason when the service becomes unavailable', async () => {
    let calls = 0
    const { service, ask } = setup()
    const working = ask.getMockImplementation()!
    ask.mockImplementation(async (state, questions) => { if (++calls > 10) throw new DecisionUnavailableError('决策服务不可用'); return working(state, questions) })
    const { id, done } = service.start(spec)
    expect(await done).toMatchObject({ status: 'failed', error: '决策服务不可用', judged: 390 })
    expect(service.get(id)!.hits.length).toBeGreaterThan(0)
    expect(service.isRunning()).toBe(false)
  })
  it('stops on request and on account change', async () => {
    const first = setup()
    const run = first.service.start(spec)
    first.service.cancel()
    expect((await run.done).status).toBe('aborted')
    let account = 'acc'
    const second = setup({ accountId: () => account })
    const started = second.service.start(spec)
    account = 'other'
    expect(await started.done).toMatchObject({ status: 'failed', error: '账号已切换，任务已停止', judged: 0 })
  })
  it('counts unanswered messages and filters by sender', async () => {
    const { service, ask } = setup()
    ask.mockImplementation(async () => ({ m1: { score: 0.9 } }))
    const meta = await service.start({ ...spec, sender: 'me' }).done
    expect(meta.total).toBe(615)
    expect(meta.judged + meta.undecided).toBe(615)
    expect(meta.judged).toBe(16)
  })
  it('validates input and ignores path-like ids', () => {
    expect(() => normalizeSpec({ ...spec, sessions: [] })).toThrow()
    expect(() => normalizeSpec({ ...spec, criterion: ' ' })).toThrow()
    expect(() => normalizeSpec({ ...spec, mode: 'classify', labels: '一个' })).toThrow()
    expect(setup().service.get('../../secret')).toBeNull()
  })
})
