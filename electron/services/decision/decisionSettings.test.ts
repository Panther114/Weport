import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConfigService } from '../config'
import { ProviderProfileService } from '../ai/providerProfiles'
import { createDecisionClient, decisionStatus, saveDecisionSettings } from './decisionCredentials'
import { DecisionUnavailableError } from './decisionClient'

vi.mock('../ai/registryRuntime', () => ({
  getModelRegistry: () => ({ findProviderModel: () => undefined, findModel: () => undefined }),
}))

const questions = { q: { type: 'noul' as const, instructions: 'Does it match?' } }
const config = () => new Map<string, unknown>() as unknown as ConfigService
const native = { mode: 'native' as const, model: 'vision', endpoint: 'https://example.invalid/systemone' }

describe('independent decision routing', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it.each([
    ['openai', '/responses'], ['openai-compatible', '/chat/completions'], ['anthropic', '/messages'],
    ['google', '/models/vision:streamGenerateContent'], ['gemini-compatible', '/chat/completions'],
  ] as const)('routes an image using %s without changing chat or retrying elsewhere', async (protocol, path) => {
    const store = config()
    const profiles = new ProviderProfileService(store)
    const profile = profiles.save({ name: 'Example', providerId: 'custom', protocol,
      baseUrl: 'https://example.invalid/v1', model: 'chat', apiKey: 'test-key' })
    const status = saveDecisionSettings(store, { mode: 'profile', profileId: profile.id, model: 'vision' })
    expect(status).toMatchObject({ provider: 'Example', model: 'vision' })
    expect(profiles.getById(profile.id)?.model).toBe('chat')
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('bad image', { status: 400 }))
    const client = createDecisionClient(store)
    await expect(client.ask([{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,YWJj' } }], questions)).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]
    expect(String(url)).toContain('https://example.invalid/v1' + path)
    expect(init?.redirect).toBe('error')
    expect(String(init?.body)).toContain('YWJj')
    if (protocol !== 'google') expect(JSON.parse(String(init?.body)).model).toBe('vision')
    profiles.remove(profile.id)
    expect(decisionStatus(store).error).toBeTruthy()
    expect(() => createDecisionClient(store)).toThrow(/移除/)
  })

  it('binds the native key to its endpoint and excludes it from status', async () => {
    const store = config()
    const status = saveDecisionSettings(store, { ...native, apiKey: 'test-key' })
    expect(JSON.stringify(status)).not.toContain('test-key')
    expect(saveDecisionSettings(store, native).hasKey).toBe(true)
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }))
    const client = createDecisionClient(store)
    await expect(client.ask('data', questions)).rejects.toThrow(DecisionUnavailableError)
    expect(client.model).toBe('vision')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith(native.endpoint, expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer test-key' }),
    }))
    expect(saveDecisionSettings(store, { ...native, endpoint: 'https://other.invalid/api' }).hasKey).toBe(false)
    expect(() => saveDecisionSettings(store, { ...native, endpoint: 'http://other.invalid/api' })).toThrow(/HTTPS/)
  })
})
