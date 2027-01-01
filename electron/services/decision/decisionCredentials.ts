import type { ConfigService } from '../config'
import { ProviderProfileService } from '../ai/providerProfiles'
import { getProviderCatalogEntry } from '../ai/providerCatalog'
import { resolveModelMetadata } from '../ai/modelRegistry'
import { getModelRegistry } from '../ai/registryRuntime'
import { ProviderDecisionClient } from './providerDecisionClient'
import { DECISION_FREE_MODEL, DECISION_MODEL, DecisionClient, type DecisionCredential, type DecisionGateway } from './decisionClient'

export interface DecisionProfileLike { providerId: string; baseUrl: string; apiKey: string }

function gatewayOf(profile: DecisionProfileLike): DecisionGateway | null {
  let url: URL | null = null
  try { url = new URL(profile.baseUrl) } catch { /* the provider id still identifies the gateway */ }
  // 密钥只会发往 opencode.ai：服务项改成了别的地址时，不把那里的密钥带过来。
  if (url && url.hostname !== 'opencode.ai') return null
  if (profile.providerId === 'opencode-go' || url?.pathname.includes('/go')) return 'go'
  if (profile.providerId === 'opencode-zen' || url) return 'zen'
  return null
}

/** 默认服务在前；同一把密钥也在另一个网关上试一次，因为用户可能选错了 Zen / Go。 */
export function decisionCredentials(profiles: DecisionProfileLike[]): DecisionCredential[] {
  const primary: DecisionCredential[] = []
  const other: DecisionCredential[] = []
  for (const profile of profiles) {
    const apiKey = String(profile.apiKey || '').trim()
    const gateway = apiKey ? gatewayOf(profile) : null
    if (!gateway) continue
    primary.push({ gateway, apiKey })
    other.push({ gateway: gateway === 'go' ? 'zen' : 'go', apiKey })
  }
  const seen = new Set<string>()
  return [...primary, ...other].filter(({ gateway, apiKey }) => {
    const key = `${gateway}:${apiKey}`
    return !seen.has(key) && Boolean(seen.add(key))
  })
}

function storedCredentials(config: ConfigService): DecisionCredential[] {
  return decisionCredentials(new ProviderProfileService(config).credentials())
}

export type DecisionSettings =
  | { mode: 'auto' }
  | { mode: 'profile'; profileId: string; model: string }
  | { mode: 'native'; endpoint: string; model: string; apiKey?: string }

export interface DecisionStatus {
  mode: DecisionSettings['mode']
  model: string
  provider: string
  hasKey: boolean
  profileId?: string
  endpoint?: string
  freeModel?: string
  error?: string
}

function nativeEndpoint(value: string): string {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('请输入完整的 System One 接口地址') }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash ||
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new Error('接口地址须使用 HTTPS，且不能包含凭据或查询参数。本地服务可使用 HTTP。')
  }
  return url.href
}

function settings(config: ConfigService): DecisionSettings {
  if (config.isValueUnreadable?.('decisionSettingsBlob')) throw new Error('无法解密决策模型配置')
  const raw = config.get('decisionSettingsBlob')
  if (!raw) return { mode: 'auto' }
  const value = JSON.parse(raw)
  if (value.mode === 'auto') return { mode: 'auto' }
  if (value.model && (value.mode === 'profile' || value.mode === 'native')) return value
  throw new Error('决策模型配置无效，请重新保存')
}

export function saveDecisionSettings(config: ConfigService, input: DecisionSettings): DecisionStatus {
  const current = settings(config)
  let next: DecisionSettings
  if (input.mode === 'auto') next = { mode: 'auto' }
  else {
    const model = String(input.model || '').trim()
    if (!model || model.length > 200) throw new Error('请输入决策模型 ID')
    if (input.mode === 'profile') {
      const profile = new ProviderProfileService(config).getById(input.profileId)
      if (!profile) throw new Error('请选择已保存的 AI 服务')
      next = { mode: 'profile', profileId: profile.id, model }
    } else if (input.mode === 'native') {
      const endpoint = nativeEndpoint(input.endpoint)
      // A saved secret must never follow an endpoint edit.
      const previous = current.mode === 'native' && current.endpoint === endpoint ? current.apiKey : ''
      next = { mode: 'native', endpoint, model, apiKey: input.apiKey === undefined ? previous : input.apiKey.trim() }
    } else throw new Error('决策模型配置无效')
  }
  config.set('decisionSettingsBlob', JSON.stringify(next))
  return decisionStatus(config)
}

export function createDecisionClient(config: ConfigService): DecisionClient {
  const choice = settings(config)
  if (choice.mode === 'auto') return new DecisionClient(storedCredentials(config))
  if (choice.mode === 'native') {
    return new DecisionClient([], { exclusiveRoute: {
      url: nativeEndpoint(choice.endpoint), apiKey: choice.apiKey, model: choice.model,
    } })
  }
  const profile = new ProviderProfileService(config).getById(choice.profileId)
  if (!profile) throw new Error('决策服务已移除，请在设置中重新选择')
  const catalog = getProviderCatalogEntry(profile.providerId)
  const resolved = resolveModelMetadata({
    registry: getModelRegistry(), registryProviderId: catalog?.registryProviderId || profile.providerId,
    defaultProtocol: catalog?.protocol, profile, modelId: choice.model,
  })
  const gateway = ['opencode-go', 'opencode-zen'].includes(profile.providerId)
  return new ProviderDecisionClient({
    ...profile, model: choice.model, modelProtocol: profile.providerId === 'custom' ? profile.protocol : resolved.protocol,
    modelMaxOutputTokens: resolved.record.limits.output,
    headers: gateway ? { 'x-opencode-session': profile.id, ...profile.headers } : profile.headers,
  })
}

export function decisionStatus(config: ConfigService): DecisionStatus {
  const choice = settings(config)
  if (choice.mode === 'profile') {
    const profile = new ProviderProfileService(config).getById(choice.profileId)
    return { mode: 'profile', profileId: choice.profileId, model: choice.model, provider: profile?.name || '',
      hasKey: Boolean(profile?.apiKey), ...(!profile && { error: '决策服务已移除，请在设置中重新选择' }) }
  }
  if (choice.mode === 'native') {
    return { mode: 'native', endpoint: choice.endpoint, model: choice.model,
      provider: new URL(choice.endpoint).host, hasKey: Boolean(choice.apiKey) }
  }
  const hasKey = storedCredentials(config).length > 0
  return { mode: 'auto', provider: 'OpenCode', hasKey, model: hasKey ? DECISION_MODEL : DECISION_FREE_MODEL, freeModel: DECISION_FREE_MODEL }
}
