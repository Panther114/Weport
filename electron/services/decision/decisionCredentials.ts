import type { ConfigService } from '../config'
import { ProviderProfileService } from '../ai/providerProfiles'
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

export function createDecisionClient(config: ConfigService): DecisionClient {
  return new DecisionClient(storedCredentials(config))
}

export function decisionStatus(config: ConfigService): { hasKey: boolean; model: string; freeModel: string } {
  const hasKey = storedCredentials(config).length > 0
  return { hasKey, model: hasKey ? DECISION_MODEL : DECISION_FREE_MODEL, freeModel: DECISION_FREE_MODEL }
}
