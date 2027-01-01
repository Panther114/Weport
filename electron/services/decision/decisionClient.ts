/**
 * 决策模型客户端（v1.3.6 实验功能）。
 *
 * 决策模型不走对话协议：请求是 `state`（待判断的内容）+ `questions`（带类型的问题），
 * 返回每个问题的概率或选项，不生成文字。
 *
 * 线路顺序：用户在 Weport 中保存的 OpenCode 密钥（jev-1.16）→ 免费模型（无需密钥）。
 * 一条线路确认不可用（密钥无效、额度用尽、连续失败）后，本次任务内不再重试它，
 * 并把原因留在 `fallbackReason` 里交给界面显示——换到免费模型必须让用户看得见。
 */
export const DECISION_MODEL = 'jev-1.16'
export const DECISION_FREE_MODEL = 'jev-1.13-free'

const ZEN_URL = 'https://opencode.ai/inference/systemone/v1/systemone'
const GO_URL = 'https://opencode.ai/inference/go/systemone/v1/systemone'
const REQUEST_TIMEOUT_MS = 45_000
const MAX_ATTEMPTS = 3

export type DecisionGateway = 'zen' | 'go'
export interface DecisionCredential { gateway: DecisionGateway; apiKey: string }

export type DecisionPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
export type DecisionQuestion =
  | { type: 'noul'; instructions: string }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
export interface DecisionAnswer { score: number; choice?: string }

interface Route { url: string; model: string; apiKey?: string }

/** 请求内容本身有问题（例如图片无法识别）：换线路也没有用，只影响这一次判断。 */
export class DecisionInputError extends Error {}
/** 所有线路都不可用。 */
export class DecisionUnavailableError extends Error {}

class RouteError extends Error {
  constructor(message: string, readonly permanent: boolean, readonly retryAfterMs = 0) { super(message) }
}

function errorText(body: any): string {
  const value = body?.error?.message ?? body?.detail?.message ?? body?.message ?? body?.detail
  return typeof value === 'string' ? value.slice(0, 200) : ''
}

function classify(status: number, body: any, retryAfter: string | null): Error {
  const text = errorText(body)
  if (status === 401 || status === 403) return new RouteError('密钥无效或没有权限', true)
  if (status === 402 || (status === 429 && /quota|credit|balance|usage limit|exceeded your/i.test(text))) return new RouteError('额度已用尽', true)
  if (status === 404) return new RouteError('当前服务不提供该模型', true)
  if (status === 429) return new RouteError('请求过于频繁', false, Math.min(30_000, Math.max(0, Number(retryAfter) || 0) * 1000))
  if (status >= 500 || status === 408) return new RouteError(`服务暂时不可用（${status}）`, false)
  return new DecisionInputError(text || `请求被拒绝（${status}）`)
}

function parseAnswers(body: any, questions: Record<string, DecisionQuestion>): Record<string, DecisionAnswer> {
  const out: Record<string, DecisionAnswer> = {}
  for (const [id, question] of Object.entries(questions)) {
    const raw = body?.answers?.[id]
    if (question.type === 'noul') {
      const score = raw?.noul
      if (typeof score === 'number' && score >= 0 && score <= 1) out[id] = { score }
    } else if (typeof raw?.choice === 'string' && Object.prototype.hasOwnProperty.call(question.criteria, raw.choice)) {
      const score = raw.probabilities?.[raw.choice] ?? raw.confidence
      out[id] = { choice: raw.choice, score: typeof score === 'number' ? Math.min(1, Math.max(0, score)) : 0 }
    }
  }
  return out
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class DecisionClient {
  private routes: Route[]
  inputTokens = 0
  fallbackReason = ''
  /** 实际作答过的模型，按首次使用排序。 */
  readonly usedModels: string[] = []

  constructor(credentials: DecisionCredential[], private readonly deps: { fetch?: typeof fetch; backoffMs?: number; exclusiveRoute?: Route } = {}) {
    if (deps.exclusiveRoute) {
      this.routes = [deps.exclusiveRoute]
      return
    }
    this.routes = credentials.map(({ gateway, apiKey }) => ({ url: gateway === 'go' ? GO_URL : ZEN_URL, model: DECISION_MODEL, apiKey }))
    this.routes.push({ url: ZEN_URL, model: DECISION_FREE_MODEL })
  }

  get model(): string { return this.routes[0]?.model || this.deps.exclusiveRoute?.model || DECISION_FREE_MODEL }

  async ask(state: string | DecisionPart[], questions: Record<string, DecisionQuestion>, signal?: AbortSignal): Promise<Record<string, DecisionAnswer>> {
    let last = '决策服务不可用'
    while (this.routes.length) {
      const route = this.routes[0]
      try {
        return await this.askRoute(route, state, questions, signal)
      } catch (error) {
        if (signal?.aborted || !(error instanceof RouteError)) throw error
        last = error.message
        // 并发请求可能已经移除了这条线路；只移除自己用过的那一条。
        if (this.routes[0] === route) {
          this.routes.shift()
          if (route.apiKey && !this.deps.exclusiveRoute) this.fallbackReason = error.message
        }
      }
    }
    throw new DecisionUnavailableError(`决策服务不可用：${last}`)
  }

  private async askRoute(route: Route, state: string | DecisionPart[], questions: Record<string, DecisionQuestion>, signal?: AbortSignal) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.request(route, state, questions, signal)
      } catch (error) {
        if (signal?.aborted || !(error instanceof RouteError) || error.permanent || attempt >= MAX_ATTEMPTS) throw error
        await wait(error.retryAfterMs || (this.deps.backoffMs ?? 800) * 2 ** (attempt - 1), signal)
      }
    }
  }

  private async request(route: Route, state: string | DecisionPart[], questions: Record<string, DecisionQuestion>, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    let response: Response
    let body: any
    try {
      response = await (this.deps.fetch ?? fetch)(route.url, {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...(route.apiKey ? { Authorization: `Bearer ${route.apiKey}` } : {}) },
        body: JSON.stringify({ model: route.model, state, questions }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      body = await response.json().catch(() => null)
    } catch (error) {
      if (signal?.aborted) throw error
      throw new RouteError(timeout.aborted ? '请求超时' : '网络连接失败', false)
    }
    if (!response.ok) throw classify(response.status, this.deps.exclusiveRoute ? null : body, response.headers.get('retry-after'))
    const answers = parseAnswers(body, questions)
    if (!Object.keys(answers).length) throw new RouteError('返回内容无法识别', false)
    this.inputTokens += Number(body?.usage?.input_tokens) || 0
    if (!this.usedModels.includes(route.model)) this.usedModels.push(route.model)
    return answers
  }
}
