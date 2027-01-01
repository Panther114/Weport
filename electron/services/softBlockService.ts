import { ConfigService } from './config'
import { chatService, type ChatSession, type Message } from './chatService'
import { wcdbService } from './wcdbService'
import { sessionKindOf } from '../../src/utils/sessionKind'
import {
  normalizeSoftBlockStore,
  softBlockTargetsForAccount,
  withSoftBlockRule,
  withoutSoftBlockRule,
  type SoftBlockApplyResult,
  type SoftBlockInspectResult,
  type SoftBlockRemoveResult,
  type SoftBlockStatus,
} from './softBlockSql'

export interface SoftBlockCandidate {
  username: string
  displayName: string
  avatarUrl?: string
  kind: 'private' | 'group'
  lastTimestamp: number
}

export interface SoftBlockRuleView {
  targetUsername: string
  displayName: string
  avatarUrl?: string
  blockedAt: number
  capturedCount: number
  tableCount: number
  sessionCount: number
  groupCount: number
  directCovered: boolean
  installed: boolean
  warnings: string[]
  error?: string
}

export interface SoftBlockState {
  success: boolean
  rules: SoftBlockRuleView[]
  candidates: SoftBlockCandidate[]
  totalCaptured: number
  repairError?: string
  error?: string
}

export interface SoftBlockEnableResult {
  success: boolean
  error?: string
  warnings?: string[]
  capturedCount?: number
  state?: SoftBlockState
}

export interface SoftBlockDisableResult {
  success: boolean
  error?: string
  warnings?: string[]
  restoredCount?: number
  state?: SoftBlockState
}

export interface SoftBlockServiceOptions {
  config?: ConfigService
  getSessions?: () => Promise<{ success: boolean; sessions?: ChatSession[]; error?: string }>
  connect?: () => Promise<{ success: boolean; error?: string }>
  enrich?: (usernames: string[]) => Promise<{
    success: boolean
    contacts?: Record<string, { displayName?: string; avatarUrl?: string }>
    error?: string
  }>
  apply?: (request: {
    targetUsername: string; sessionIds: string[]; blockedAt?: number
  }) => Promise<SoftBlockApplyResult>
  inspect?: (request: {
    targets: string[]; sessionIds: string[]; repair?: boolean
    rules?: Record<string, { blockedAt?: number }>
  }) => Promise<SoftBlockInspectResult>
  /** Quiet period and minimum spacing for repairs triggered by database changes. */
  repairDelayMs?: number
  repairIntervalMs?: number
  invalidate?: () => Promise<unknown>
  remove?: (request: { targetUsername: string }) => Promise<SoftBlockRemoveResult>
}

function cleanName(value: unknown): string {
  return String(value ?? '').trim().slice(0, 120)
}

function isUsableCandidate(session: ChatSession): boolean {
  const username = String(session?.username || '').trim()
  if (!username) return false
  if (username.toLowerCase().includes('placeholder_foldgroup')) return false
  return sessionKindOf(username) !== 'official'
}

export class SoftBlockService {
  private readonly config: ConfigService
  private readonly getSessionsImpl: NonNullable<SoftBlockServiceOptions['getSessions']>
  private readonly connectImpl: NonNullable<SoftBlockServiceOptions['connect']>
  private readonly enrichImpl: NonNullable<SoftBlockServiceOptions['enrich']>
  private readonly applyImpl: NonNullable<SoftBlockServiceOptions['apply']>
  private readonly inspectImpl: NonNullable<SoftBlockServiceOptions['inspect']>
  private readonly removeImpl: NonNullable<SoftBlockServiceOptions['remove']>
  private readonly invalidate: () => Promise<unknown>
  private queue: Promise<unknown> = Promise.resolve()
  private readonly repairDelayMs: number
  private readonly repairIntervalMs: number
  private repairTimer: ReturnType<typeof setTimeout> | null = null
  private lastRepairAt = 0

  constructor(options: SoftBlockServiceOptions = {}) {
    this.config = options.config || ConfigService.getInstance()
    this.getSessionsImpl = options.getSessions || (() => chatService.getSessions())
    this.connectImpl = options.connect || (() => chatService.connect())
    this.enrichImpl = options.enrich || ((usernames) => chatService.enrichSessionsContactInfo(usernames))
    this.applyImpl = options.apply || ((request) => wcdbService.applySoftBlock(request))
    this.inspectImpl = options.inspect || ((request) => wcdbService.inspectSoftBlocks(request))
    this.invalidate = options.invalidate || (() => chatService.invalidateDerivedCaches().catch(() => undefined))
    this.removeImpl = options.remove || ((request) => wcdbService.removeSoftBlock(request))
    this.repairDelayMs = options.repairDelayMs ?? 5_000
    this.repairIntervalMs = options.repairIntervalMs ?? 5 * 60_000
  }

  /**
   * WeChat changed its databases. New message tables have no trigger yet, so
   * re-check the saved rules, at most once per interval.
   */
  handleDbChange(): void {
    if (this.repairTimer || !this.hasRules()) return
    const wait = Math.max(this.repairDelayMs, this.lastRepairAt + this.repairIntervalMs - Date.now())
    this.repairTimer = setTimeout(() => {
      this.repairTimer = null
      void this.reconcileOnStartup()
    }, wait)
    this.repairTimer.unref?.()
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  private currentAccount(): string {
    return this.config.getMyWxidCleaned() || 'default'
  }

  getRules(account = this.currentAccount()): Array<{ targetUsername: string; displayName?: string; blockedAt: number }> {
    return softBlockTargetsForAccount(this.config.get('softBlockedUsers'), account)
  }

  hasRules(): boolean {
    return this.getRules().length > 0
  }

  isBlocked(targetUsername: string, account = this.currentAccount()): boolean {
    const target = String(targetUsername || '').trim()
    if (!target) return false
    return Boolean(normalizeSoftBlockStore(this.config.get('softBlockedUsers'))[account]?.[target])
  }

  async messages(offset: number, limit: number, targetUsername?: string, scope: 'all' | 'private' | 'group' = 'all') {
    const account = this.currentAccount()
    const empty = { success: true, messages: [], nextOffset: 0, hasMore: false, error: undefined }
    if (!this.hasRules() || (targetUsername && !this.isBlocked(targetUsername))) return empty
    // Privacy filtering happens after SQL pagination. Advance by raw rows to
    // avoid repeating or stalling on a page consisting entirely of locked rows.
    let result
    do {
      result = await chatService.getSoftBlockMessages('', { offset, limit, targetUsername, scope })
      if (result.nextOffset <= offset || account !== this.currentAccount()) break
      offset = result.nextOffset
    } while (result.success && result.hasMore && !result.messages.length)
    if (account !== this.currentAccount()) return empty
    return {
      ...result,
      messages: result.messages.map(message => ({
        id: message.messageKey, targetUsername: String(message.senderUsername || ''), sessionId: message.sessionId,
        createTime: message.createTime, text: message.parsedContent || message.fileName || message.linkTitle || '[消息]',
      })),
    }
  }

  /** Read only held rows when a chat is already open, leaving its live cursor untouched. */
  async readerHeldMessages(sessionId: string, startTime: number, endTime: number, offset: number) {
    const account = this.currentAccount()
    const empty = { success: true, messages: [], hasMore: false, nextOffset: 0 }
    if (!sessionId || !this.hasRules()) return empty
    const held = await chatService.getSoftBlockMessages(sessionId, { startTime, endTime, offset, limit: 100 })
    return account === this.currentAccount() ? held : empty
  }

  /** Preserve the engine's raw cursor. A partially consumed live page is resumed
   * by its visible index, independently from the offset in the vault. */
  async readerPage(sessionId: string, offset: number, limit: number, startTime: number, endTime: number,
    ascending: boolean, cursor?: { saved: number; skip: number }) {
    const account = this.currentAccount()
    const live = await chatService.getMessages(sessionId, offset, limit, startTime, endTime, ascending)
    if (account !== this.currentAccount()) return { success: false, error: '账号已切换，请重试' }
    if (!sessionId || ascending || !live.success || !this.hasRules()) return live
    const saved = Math.max(0, Math.trunc(cursor?.saved || 0))
    const held = await chatService.getSoftBlockMessages(sessionId, { offset: saved, limit, startTime, endTime })
    if (account !== this.currentAccount()) return { success: false, error: '账号已切换，请重试' }
    if (!held.success) return { ...live, vaultError: held.error || '无法读取已拦截的消息' }
    return mergeReaderPage(live, held, offset, limit, saved, Math.max(0, Math.trunc(cursor?.skip || 0)))
  }

  /** Refresh the page, re-applying triggers for new WeChat message shards. */
  getState(): Promise<SoftBlockState> {
    return this.enqueue(() => this.getStateInternal())
  }

  enable(targetUsername: string, preferredDisplayName?: string): Promise<SoftBlockEnableResult> {
    return this.enqueue(async () => {
      const target = String(targetUsername || '').trim()
      const preferredName = cleanName(preferredDisplayName)
      if (!target) return { success: false, error: '未选择联系人' }
      if (sessionKindOf(target) === 'group') return { success: false, error: '只能屏蔽联系人，不能屏蔽整个群聊' }
      if (sessionKindOf(target) === 'official') return { success: false, error: '不支持屏蔽服务号与系统会话' }
      const account = this.currentAccount()
      try {
        const connected = await this.connectImpl()
        if (!connected.success) return { success: false, error: connected.error || '数据库未连接' }
        const sessions = await this.loadCandidates()
        if (!sessions.success) return { success: false, error: sessions.error || '读取会话失败' }
        if (this.currentAccount() !== account) return { success: false, error: '账号已切换，请重试' }
        const sessionIds = Array.from(new Set([...sessions.candidates.map((item) => item.username), target]))
        const existing = normalizeSoftBlockStore(this.config.get('softBlockedUsers'))[account]?.[target]
        const blockedAt = existing?.blockedAt || Date.now()
        const applied = await this.applyImpl({ targetUsername: target, sessionIds, blockedAt })
        if (!applied.success) {
          if (!existing && this.currentAccount() === account) {
            const rollback = await this.removeImpl({ targetUsername: target }).catch(() => null)
            if (!rollback?.success) {
              this.config.set('softBlockedUsers', withSoftBlockRule(this.config.get('softBlockedUsers'), account, target,
                { displayName: preferredName || target, blockedAt }))
              return { success: false, error: '屏蔽未完成，但可能已对部分聊天生效。请刷新后重试，或解除屏蔽。' }
            }
          }
          return { success: false, error: applied.error || '屏蔽失败，请重试', warnings: applied.warnings }
        }
        if (this.currentAccount() !== account) {
          return { success: false, error: '账号已切换，请重试' }
        }
        const candidate = sessions.candidates.find((item) => item.username === target)
        const nextStore = withSoftBlockRule(this.config.get('softBlockedUsers'), account, target, {
          displayName: cleanName(existing?.displayName || preferredName || candidate?.displayName || target),
          blockedAt,
        })
        this.config.set('softBlockedUsers', nextStore)
        const state = await this.getStateInternal()
        return {
          success: true,
          warnings: applied.warnings,
          capturedCount: Number(applied.capturedCount || 0),
          state,
        }
      } catch (error) {
        return { success: false, error: String((error as Error)?.message || error) }
      }
    })
  }

  disable(targetUsername: string): Promise<SoftBlockDisableResult> {
    return this.enqueue(async () => {
      const target = String(targetUsername || '').trim()
      if (!target) return { success: false, error: '未选择联系人' }
      const account = this.currentAccount()
      try {
        const connected = await this.connectImpl()
        if (!connected.success) return { success: false, error: connected.error || '数据库未连接' }
        if (this.currentAccount() !== account) return { success: false, error: '账号已切换，请重试' }
        const removed = await this.removeImpl({ targetUsername: target })
        if (!removed.success) {
          return {
            success: false,
            error: removed.error || '解除失败，已拦截的消息仍保存在 Weport 中',
            warnings: removed.warnings,
          }
        }
        if (this.currentAccount() !== account) {
          return { success: false, error: '账号已切换，请重试' }
        }
        await this.invalidate()
        const nextStore = withoutSoftBlockRule(this.config.get('softBlockedUsers'), account, target)
        this.config.set('softBlockedUsers', nextStore)
        const state = await this.getStateInternal()
        return {
          success: true,
          warnings: removed.warnings,
          restoredCount: Number(removed.restoredCount || 0),
          state,
        }
      } catch (error) {
        return { success: false, error: String((error as Error)?.message || error) }
      }
    })
  }

  /** Startup hook: only touches the DB when this account has saved rules. */
  async reconcileOnStartup(): Promise<void> {
    if (!this.hasRules()) return
    this.lastRepairAt = Date.now()
    try {
      await this.getState()
    } catch {
      /* startup repair is best effort; the page's refresh retries */
    }
  }

  private async loadCandidates(): Promise<{ success: boolean; candidates: SoftBlockCandidate[]; error?: string }> {
    const result = await this.getSessionsImpl()
    if (!result.success || !Array.isArray(result.sessions)) {
      return { success: false, candidates: [], error: result.error || '读取会话失败' }
    }
    const rows = result.sessions.filter(isUsableCandidate)
    const enrichedIds = rows
      .filter((session) => !session.displayName || session.displayName === session.username || !session.avatarUrl)
      .map((session) => session.username)
    let contacts: Record<string, { displayName?: string; avatarUrl?: string }> = {}
    if (enrichedIds.length > 0) {
      try {
        const enriched = await this.enrichImpl(enrichedIds)
        if (enriched.success && enriched.contacts) contacts = enriched.contacts
      } catch { /* names fall back to the session/cache value */ }
    }
    const candidates: SoftBlockCandidate[] = rows.map((session) => {
      const username = String(session.username || '').trim()
      const contact = contacts[username]
      const displayName = cleanName(contact?.displayName || session.displayName) || username
      return {
        username,
        displayName,
        avatarUrl: contact?.avatarUrl || session.avatarUrl || undefined,
        kind: sessionKindOf(username) === 'group' ? 'group' as const : 'private' as const,
        lastTimestamp: Number(session.lastTimestamp || session.sortTimestamp || 0),
      }
    }).sort((left, right) => {
      if (left.lastTimestamp !== right.lastTimestamp) return right.lastTimestamp - left.lastTimestamp
      return left.displayName.localeCompare(right.displayName, 'zh-CN')
    })
    return { success: true, candidates }
  }

  private async getStateInternal(): Promise<SoftBlockState> {
    const account = this.currentAccount()
    const connected = await this.connectImpl()
    if (!connected.success) {
      return { success: false, rules: [], candidates: [], totalCaptured: 0, error: connected.error || '数据库未连接' }
    }
    const loaded = await this.loadCandidates()
    if (!loaded.success) {
      return { success: false, rules: [], candidates: [], totalCaptured: 0, error: loaded.error || '读取会话失败' }
    }
    if (account !== this.currentAccount()) {
      return { success: false, rules: [], candidates: [], totalCaptured: 0, error: '账号已切换，请重试' }
    }
    const rules = softBlockTargetsForAccount(this.config.get('softBlockedUsers'), account)
    const candidateMap = new Map(loaded.candidates.map((candidate) => [candidate.username, candidate]))
    let statuses = new Map<string, SoftBlockStatus>()
    let repairError = ''
    if (rules.length > 0) {
      try {
        const inspected = await this.inspectImpl({
          targets: rules.map((rule) => rule.targetUsername),
          sessionIds: Array.from(new Set([...loaded.candidates.map((item) => item.username), ...rules.map((rule) => rule.targetUsername)])),
          rules: Object.fromEntries(rules.map((rule) => [rule.targetUsername, { blockedAt: rule.blockedAt }])),
          repair: true,
        })
        if (inspected.success && Array.isArray(inspected.statuses)) {
          statuses = new Map(inspected.statuses.map((status) => [status.targetUsername, status]))
        } else {
          repairError = inspected.error || '无法检查屏蔽状态'
        }
      } catch (error) {
        repairError = String((error as Error)?.message || error)
      }
    }
    if (account !== this.currentAccount()) {
      return { success: false, rules: [], candidates: [], totalCaptured: 0, error: '账号已切换，请重试' }
    }
    const views: SoftBlockRuleView[] = rules.map((rule) => {
      const candidate = candidateMap.get(rule.targetUsername)
      const status = statuses.get(rule.targetUsername)
      return {
        targetUsername: rule.targetUsername,
        displayName: cleanName(rule.displayName || candidate?.displayName) || rule.targetUsername,
        avatarUrl: candidate?.avatarUrl,
        blockedAt: rule.blockedAt,
        capturedCount: Number(status?.capturedCount || 0),
        tableCount: Number(status?.tableCount || 0),
        sessionCount: Number(status?.sessionCount || 0),
        groupCount: Number(status?.groupCount || 0),
        directCovered: status?.directCovered === true,
        installed: status?.installed === true,
        warnings: status?.warnings || [],
        error: repairError || status?.error,
      }
    })
    return {
      success: true,
      rules: views,
      candidates: loaded.candidates,
      totalCaptured: views.reduce((sum, rule) => sum + rule.capturedCount, 0),
      ...(repairError ? { repairError } : {}),
    }
  }
}

type ReaderBatch = { messages?: Message[]; hasMore?: boolean; nextOffset?: number }

export function mergeReaderPage(live: ReaderBatch, held: ReaderBatch, offset: number, limit: number, saved: number, skip: number) {
  const normal = [...(live.messages || [])].reverse().slice(skip)
  const captured = held.messages || []
  const messages: Message[] = []
  let a = 0
  let b = 0
  while (messages.length < limit && (a < normal.length || b < captured.length)) {
    // A short native page can still have a continuation after row filtering.
    if ((a === normal.length && live.hasMore) || (b === captured.length && held.hasMore)) break
    if (b === captured.length || (a < normal.length && normal[a].createTime >= captured[b].createTime)) {
      messages.push(normal[a++])
    } else messages.push(captured[b++])
  }
  const complete = a === normal.length
  return {
    success: true, messages: messages.reverse(),
    nextOffset: complete ? live.nextOffset ?? offset + skip + a : offset,
    vaultCursor: { saved: saved + b, skip: complete ? 0 : skip + a },
    hasMore: !complete || b < captured.length || live.hasMore === true || held.hasMore === true,
  }
}

export const softBlockService = new SoftBlockService()
