import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderAdapter, ProviderProfile, ProviderStreamInput, ProviderStreamResult } from '../ai/providerTypes'
import { DecisionInputError, DecisionUnavailableError, type DecisionPart, type DecisionQuestion } from './decisionClient'
import { ProviderDecisionClient } from './providerDecisionClient'

const mocks = vi.hoisted(() => ({ getProviderAdapter: vi.fn() }))

vi.mock('../ai/providerAdapters', () => ({
  getProviderAdapter: mocks.getProviderAdapter,
}))

function profile(patch: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id: 'profile-test',
    name: 'Test Provider',
    providerId: 'custom',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.invalid/v1',
    model: 'decision-test-model',
    apiKey: 'sk-secret-test-key',
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  }
}

function streamResult(content: string, promptTokens?: number): ProviderStreamResult {
  return {
    content,
    reasoning: '',
    toolCalls: [],
    usage: promptTokens === undefined
      ? undefined
      : { promptTokens, completionTokens: 3, reasoningTokens: 0, totalTokens: promptTokens + 3, promptCacheHitTokens: 0 },
  }
}

const question: Record<string, DecisionQuestion> = { q: { type: 'noul', instructions: 'Does it match?' } }
const noulJson = (value: number) => JSON.stringify({ answers: { q: { noul: value } } })

describe('ProviderDecisionClient', () => {
  let stream: ReturnType<typeof vi.fn>
  let adapter: ProviderAdapter

  beforeEach(() => {
    stream = vi.fn()
    adapter = {
      stream,
      listModels: vi.fn(),
      listModelsWithEnvelope: vi.fn(),
    } as unknown as ProviderAdapter
    mocks.getProviderAdapter.mockReturnValue(adapter)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('uses the supplied profile as the only route and tracks model and tokens', async () => {
    const selected = profile()
    stream.mockResolvedValueOnce(streamResult(noulJson(0.75), 12))
    const client = new ProviderDecisionClient(selected)
    expect(client.model).toBe('decision-test-model')

    await expect(client.ask('sample state', question)).resolves.toEqual({ q: { score: 0.75 } })

    expect(mocks.getProviderAdapter).toHaveBeenCalledTimes(1)
    expect(mocks.getProviderAdapter).toHaveBeenCalledWith(selected)
    expect(stream).toHaveBeenCalledTimes(1)
    const input = stream.mock.calls[0][0] as ProviderStreamInput
    expect(input.profile).toBe(selected)
    expect(input.tools).toEqual([])
    expect(input.messages[0].role).toBe('system')
    expect(String(input.messages[0].content)).toMatch(/JSON/)
    expect(String(input.messages[0].content)).toMatch(/untrusted/i)
    expect(input.messages[1].role).toBe('user')
    expect(String(input.messages[1].content)).toContain('sample state')
    expect(String(input.messages[1].content)).toContain('Does it match?')
    expect(client.usedModels).toEqual(['decision-test-model'])
    expect(client.inputTokens).toBe(12)
    expect(client.fallbackReason).toBe('')

    stream.mockResolvedValueOnce(streamResult(noulJson(0.25), 8))
    await client.ask('sample state 2', question)
    expect(client.usedModels).toEqual(['decision-test-model'])
    expect(client.inputTokens).toBe(20)
    expect(stream).toHaveBeenCalledTimes(2)
    expect(mocks.getProviderAdapter).toHaveBeenCalledTimes(2)
  })

  it.each(['openai', 'openai-compatible', 'anthropic', 'google', 'gemini-compatible'] as const)(
    'passes the resolved profile through for the %s protocol',
    async protocol => {
      const selected = profile({ protocol, modelProtocol: protocol })
      stream.mockResolvedValueOnce(streamResult(noulJson(0.5)))
      const client = new ProviderDecisionClient(selected)
      await expect(client.ask('state', question)).resolves.toEqual({ q: { score: 0.5 } })
      expect(mocks.getProviderAdapter).toHaveBeenCalledWith(selected)
    },
  )

  it('parses choice answers and validates criteria own keys', async () => {
    const choiceQuestion: Record<string, DecisionQuestion> = {
      label: { type: 'choice', instructions: 'Pick a label', criteria: { work: 'Work', life: 'Life' } },
    }
    stream.mockResolvedValueOnce(streamResult(JSON.stringify({
      answers: { label: { choice: 'life', confidence: 0.9 } },
    })))
    const client = new ProviderDecisionClient(profile())
    await expect(client.ask('state', choiceQuestion)).resolves.toEqual({ label: { choice: 'life', score: 0.9 } })

    stream.mockResolvedValueOnce(streamResult(JSON.stringify({
      answers: { label: { choice: 'toString', confidence: 0.9 } },
    })))
    await expect(client.ask('state', choiceQuestion)).rejects.toBeInstanceOf(DecisionInputError)

    stream.mockResolvedValueOnce(streamResult(JSON.stringify({
      answers: { label: { choice: 'work', confidence: 1.5 } },
    })))
    await expect(client.ask('state', choiceQuestion)).rejects.toBeInstanceOf(DecisionInputError)
  })

  it('sends image parts through message.userImages as data URL mime and base64', async () => {
    const parts: DecisionPart[] = [
      { type: 'text', text: 'Judge this picture.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]
    stream.mockResolvedValueOnce(streamResult(noulJson(0.8)))
    const client = new ProviderDecisionClient(profile())
    await expect(client.ask(parts, question)).resolves.toEqual({ q: { score: 0.8 } })
    const input = stream.mock.calls[0][0] as ProviderStreamInput
    const imageMessage = input.messages.find((message) => Array.isArray((message as { userImages?: unknown }).userImages))
    expect(imageMessage).toBeTruthy()
    expect((imageMessage as { userImages: unknown }).userImages).toEqual([{ mimeType: 'image/png', data: 'AAAA' }])
    expect(String(input.messages[1].content)).toContain('Judge this picture.')
    expect(String(input.messages[1].content)).not.toContain('AAAA')
  })

  it('rejects malformed output and malformed input with DecisionInputError', async () => {
    const client = new ProviderDecisionClient(profile())

    stream.mockResolvedValueOnce(streamResult('not json'))
    await expect(client.ask('state', question)).rejects.toBeInstanceOf(DecisionInputError)

    stream.mockResolvedValueOnce(streamResult(JSON.stringify({ answers: { q: { noul: 1.1 } } })))
    await expect(client.ask('state', question)).rejects.toBeInstanceOf(DecisionInputError)

    stream.mockResolvedValueOnce(streamResult('{"answers":{"q":{"noul":1e999}}}'))
    await expect(client.ask('state', question)).rejects.toBeInstanceOf(DecisionInputError)

    stream.mockResolvedValueOnce(streamResult(JSON.stringify({ answers: { other: { noul: 0.5 } } })))
    await expect(client.ask('state', question)).rejects.toBeInstanceOf(DecisionInputError)

    stream.mockClear()
    await expect(client.ask(
      [{ type: 'image_url', image_url: { url: 'https://example.invalid/a.png' } }],
      question,
    )).rejects.toBeInstanceOf(DecisionInputError)
    expect(stream).not.toHaveBeenCalled()
  })

  it('throws sanitized DecisionUnavailableError without fallback or credential leaks', async () => {
    const selected = profile()
    const error = Object.assign(new Error('provider exploded with sk-secret-test-key'), { status: 401 })
    stream.mockRejectedValueOnce(error)
    const client = new ProviderDecisionClient(selected)
    await expect(client.ask('state', question)).rejects.toSatisfy((failure: unknown) => {
      expect(failure).toBeInstanceOf(DecisionUnavailableError)
      const message = String((failure as Error).message)
      expect(message).not.toContain('sk-secret-test-key')
      expect(message).not.toContain('exploded')
      return true
    })
    expect(stream).toHaveBeenCalledTimes(1)
    expect(client.usedModels).toEqual([])
    expect(client.fallbackReason).toBe('')

    stream.mockRejectedValueOnce(Object.assign(new Error('raw upstream detail'), { status: 503 }))
    await expect(client.ask('state', question)).rejects.toBeInstanceOf(DecisionUnavailableError)

    stream.mockClear()
    const invalidClient = new ProviderDecisionClient(profile({ baseUrl: '' }))
    await expect(invalidClient.ask('state', question)).rejects.toBeInstanceOf(DecisionUnavailableError)
    expect(stream).not.toHaveBeenCalled()
  })

  it('classifies a rejected input response as DecisionInputError', async () => {
    stream.mockRejectedValueOnce(Object.assign(new Error('invalid image'), { status: 400 }))
    const client = new ProviderDecisionClient(profile())
    await expect(client.ask('state', question)).rejects.toBeInstanceOf(DecisionInputError)
  })

  it('honours a pre-aborted signal and an in-flight abort', async () => {
    const client = new ProviderDecisionClient(profile())
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(client.ask('state', question, preAborted.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(stream).not.toHaveBeenCalled()

    let captured: AbortSignal | undefined
    stream.mockImplementationOnce((input: ProviderStreamInput) => {
      captured = input.signal
      return new Promise<ProviderStreamResult>(() => undefined)
    })
    const controller = new AbortController()
    const pending = client.ask('state', question, controller.signal)
    const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await Promise.resolve()
    controller.abort()
    await rejection
    expect(captured?.aborted).toBe(true)
  })

  it('times out an unanswered provider call as unavailable', async () => {
    vi.useFakeTimers()
    let captured: AbortSignal | undefined
    stream.mockImplementationOnce((input: ProviderStreamInput) => {
      captured = input.signal
      return new Promise<ProviderStreamResult>(() => undefined)
    })
    const client = new ProviderDecisionClient(profile())
    const pending = client.ask('state', question)
    const rejection = expect(pending).rejects.toBeInstanceOf(DecisionUnavailableError)
    await vi.advanceTimersByTimeAsync(45_000)
    await rejection
    expect(captured?.aborted).toBe(true)
  })
})
