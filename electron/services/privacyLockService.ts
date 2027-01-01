/**
 * 锁定（v1.3.5）：被锁定的聊天与消息只对用户本人在阅读器里可见。
 *
 * 规则（见 AGENTS.md「锁定」一条与 docs/v1.3.5-plan.md §2）：
 * - 锁定的聊天在所有会话列表里消失（包括用户自己的列表；从「设置 → 隐私 → 已锁定」打开）。
 * - WeportAI、WeBot、WeClone、MCP、HTTP、CLI、搜索、分析、导出、通知都读不到锁定的聊天，
 *   也读不到未锁定聊天里被锁定的单条消息。
 * - 只有渲染层的 `chat:*` 通道（阅读器与界面本身）以「本人读取」身份运行：锁定的消息照常返回，
 *   但带 `privacyLocked: true`，由界面折叠显示。
 *
 * 执行点只有两处，不在每个消费者里各写一遍：
 * 1. `wcdbService.callWorker` → {@link guardWorkerCall}：所有数据库请求（游标、聚合、原始 SQL）。
 * 2. `chatService` 的公开读取方法 → {@link installChatServiceGuards}：会话列表与消息结果，
 *    覆盖 chatService 内部缓存（缓存可能是在本人读取时填充的）。
 */
import { AsyncLocalStorage } from 'async_hooks'
import { createHash } from 'crypto'
import type { PrivacyLockAccount } from './config'

const ownerRead = new AsyncLocalStorage<boolean>()

/** Runs `fn` as the user's own read (reader and UI). Only `chat:*` IPC handlers may use it. */
export function runAsOwner<T>(fn: () => T): T {
  return ownerRead.run(true, fn)
}

export function isOwnerRead(): boolean {
  return ownerRead.getStore() === true
}

export interface MessageRef { localId: string | number; createTime: number; serverId?: string | number }

export interface PrivacyLockStore {
  read(): Record<string, PrivacyLockAccount>
  write(value: Record<string, PrivacyLockAccount>): void
  accountId(): string
}

const DENIED = '找不到这个会话'
const MESSAGE_DENIED = '消息不存在或已不可读'

function messageKey(localId: unknown, createTime: unknown): string {
  return `${String(localId ?? '').trim()}@${Math.floor(Number(createTime) || 0)}`
}

function emptyAccount(): PrivacyLockAccount {
  return { sessions: {}, messages: {} }
}

function normalizeSeconds(value: unknown): number {
  const n = Math.floor(Number(value) || 0)
  return n > 1e11 ? Math.floor(n / 1000) : n
}

function rowSessionId(row: any): string {
  return String(row?.sessionId ?? row?.session_id ?? row?.username ?? row?.userName ?? row?.talker ?? row?.strTalker ?? '').trim()
}

function rowRef(row: any): MessageRef | null {
  if (!row || typeof row !== 'object') return null
  const localId = row.__weport_local_id_text ?? row.localIdRaw ?? row.localId ?? row.local_id ?? row.id
  const createTime = row.createTime ?? row.create_time ?? row.createtime ?? row.ts
  if (createTime === undefined || (localId === undefined && !row.server_id && !row.serverId)) return null
  return { localId: localId ?? '', createTime: normalizeSeconds(createTime), serverId: row.__weport_server_id_text ?? row.serverIdRaw ?? row.serverId ?? row.server_id ?? row.msg_svr_id }
}

export class PrivacyLockService {
  private listeners = new Set<() => void>()
  private snapshot: Record<string, PrivacyLockAccount> | null = null
  private fixedAccount: string | null = null

  constructor(private store: PrivacyLockStore | null) {}

  /** Bind before starting any readers. Existing chat guards retain this instance. */
  bindStore(store: PrivacyLockStore): void {
    this.store = store
    this.fixedAccount = null
    this.snapshot = null
  }

  /** Worker threads (annual report) have no config store: the main process hands them a snapshot. */
  useSnapshot(accountId: string, account: PrivacyLockAccount): void {
    this.store = null
    this.fixedAccount = accountId
    this.snapshot = { [accountId]: account }
  }

  exportSnapshot(): { accountId: string; account: PrivacyLockAccount } {
    return { accountId: this.accountId(), account: this.account() }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private all(): Record<string, PrivacyLockAccount> {
    if (this.snapshot) return this.snapshot
    // A damaged or unreadable encrypted store must never silently disable locks.
    return this.store?.read() ?? {}
  }

  private accountId(): string {
    if (this.fixedAccount !== null) return this.fixedAccount
    try { return String(this.store?.accountId() || '').trim() } catch { return '' }
  }

  account(): PrivacyLockAccount {
    const raw = this.all()[this.accountId()]
    return { sessions: { ...(raw?.sessions || {}) }, messages: { ...(raw?.messages || {}) }, messageSessionNames: { ...(raw?.messageSessionNames || {}) } }
  }

  private save(next: PrivacyLockAccount): void {
    const id = this.accountId()
    if (!id) throw new Error('没有选择微信账号')
    const all = { ...this.all(), [id]: next }
    if (this.snapshot) this.snapshot = all
    else this.store?.write(all)
    for (const listener of this.listeners) {
      try { listener() } catch { /* a listener must not block the lock */ }
    }
  }

  hasAnyLock(): boolean {
    const account = this.all()[this.accountId()]
    if (!account) return false
    return Object.keys(account.sessions || {}).length > 0 ||
      Object.values(account.messages || {}).some((group) => Object.keys(group || {}).length > 0)
  }

  isSessionLocked(sessionId: unknown): boolean {
    const id = String(sessionId ?? '').trim()
    return Boolean(id) && Boolean(this.all()[this.accountId()]?.sessions?.[id])
  }

  lockedSessionIds(): Set<string> {
    return new Set(Object.keys(this.all()[this.accountId()]?.sessions || {}))
  }

  withoutLockedPreview<T>(row: T): T {
    const item = row as any
    const group = this.all()[this.accountId()]?.messages?.[rowSessionId(row)]
    if (!group) return row
    const last = normalizeSeconds(item.lastTimestamp ?? item.last_timestamp ?? item.last_msg_time ?? item.lastMsgTime)
    if (last && !Object.values(group).some(entry => entry.createTime === last)) return row
    const copy = { ...item }
    for (const key of ['summary', 'digest', 'last_msg', 'lastMsg', 'lastMsgSender', 'last_msg_sender']) {
      if (key in copy) copy[key] = ''
    }
    return copy
  }

  // Cached media reads can omit timestamps. In that case a local ID match is sufficient.
  blocksMedia(sessionId: string, localId: unknown, time?: unknown, serverId?: unknown): boolean {
    const group = this.all()[this.accountId()]?.messages?.[sessionId]
    if (!group) return false
    return Object.values(group).some(entry =>
      (entry.serverId && entry.serverId === String(serverId)) ||
      ((!Number(localId) || entry.localId === String(localId)) && (!Number(time) || entry.createTime === normalizeSeconds(time))))
  }

  isMessageLocked(sessionId: string, ref: MessageRef): boolean {
    const group = this.all()[this.accountId()]?.messages?.[sessionId]
    if (!group) return false
    if (group[messageKey(ref.localId, normalizeSeconds(ref.createTime))]) return true
    const server = String(ref.serverId ?? '').trim()
    if (!server || server === '0') return false
    return Object.values(group).some((entry) => entry.serverId === server)
  }

  /** Lower-case table names (`msg_<md5>`) of locked chats, for raw-SQL guarding. */
  lockedTableNames(): string[] {
    return [...this.lockedSessionIds()].map((id) => `msg_${createHash('md5').update(id).digest('hex')}`)
  }

  /** Drops locked messages (non-owner) or marks them (owner). Rows may be raw or parsed. */
  applyToMessages<T>(sessionId: string, rows: T[], owner: boolean): T[] {
    if (!Array.isArray(rows) || rows.length === 0) return rows
    const group = this.all()[this.accountId()]?.messages?.[sessionId]
    if (!group || Object.keys(group).length === 0) return rows
    if (owner) {
      return rows.map((row) => {
        const ref = rowRef(row)
        return ref && this.isMessageLocked(sessionId, ref) ? { ...(row as object), privacyLocked: true } as T : row
      })
    }
    return rows.filter((row) => {
      const ref = rowRef(row)
      return !ref || !this.isMessageLocked(sessionId, ref)
    })
  }

  lockSessions(entries: Array<{ id: string; name?: string }>): void {
    const next = this.account()
    const now = Date.now()
    for (const entry of entries) {
      const id = String(entry?.id || '').trim()
      if (id && !next.sessions[id]) next.sessions[id] = { name: entry.name ? String(entry.name).slice(0, 80) : undefined, lockedAt: now }
    }
    this.save(next)
  }

  unlockSessions(ids: string[]): void {
    const next = this.account()
    for (const id of ids) delete next.sessions[String(id || '').trim()]
    this.save(next)
  }

  lockMessages(sessionId: string, refs: MessageRef[], sessionName?: string): number {
    const id = String(sessionId || '').trim()
    if (!id) throw new Error('缺少会话')
    const next = this.account()
    const name = String(sessionName || '').trim()
    if (name) next.messageSessionNames = { ...(next.messageSessionNames || {}), [id]: name }
    const group = { ...(next.messages[id] || {}) }
    const now = Date.now()
    let added = 0
    for (const ref of refs) {
      const localId = String(ref?.localId ?? '').trim()
      const createTime = normalizeSeconds(ref?.createTime)
      if (!/^\d+$/.test(localId) || createTime <= 0) continue
      const key = messageKey(localId, createTime)
      if (group[key]) continue
      const serverId = String(ref.serverId ?? '').trim()
      group[key] = { localId, createTime, ...(serverId && serverId !== '0' ? { serverId } : {}), lockedAt: now }
      added++
    }
    next.messages[id] = group
    this.save(next)
    return added
  }

  unlockMessages(sessionId: string, refs?: MessageRef[]): void {
    const id = String(sessionId || '').trim()
    const next = this.account()
    if (!refs) delete next.messages[id]
    else {
      const group = { ...(next.messages[id] || {}) }
      for (const ref of refs) delete group[messageKey(ref.localId, normalizeSeconds(ref.createTime))]
      if (Object.keys(group).length) next.messages[id] = group
      else delete next.messages[id]
    }
    if (!next.messages[id] && next.messageSessionNames) delete next.messageSessionNames[id]
    this.save(next)
  }

  /** Settings → Privacy list. Names are recorded at lock time because locked chats leave every session list. */
  list(): { sessions: Array<{ id: string; name?: string; lockedAt: number }>; messages: Array<{ sessionId: string; name?: string; count: number; lastLockedAt: number; locked: Array<{ localId: string; createTime: number }> }> } {
    const account = this.account()
    return {
      sessions: Object.entries(account.sessions).map(([id, value]) => ({ id, name: value.name, lockedAt: value.lockedAt }))
        .sort((a, b) => b.lockedAt - a.lockedAt),
      messages: Object.entries(account.messages)
        .filter(([, group]) => Object.keys(group || {}).length > 0)
        .map(([sessionId, group]) => {
          const values = Object.values(group)
          return { sessionId, name: account.messageSessionNames?.[sessionId], count: values.length, lastLockedAt: Math.max(...values.map((v) => v.lockedAt)),
            locked: values.map((v) => ({ localId: v.localId, createTime: v.createTime })) }
        })
        .sort((a, b) => b.lastLockedAt - a.lastLockedAt),
    }
  }
}

// ---------------------------------------------------------------------------
// Database guard (wcdbService.callWorker)
// ---------------------------------------------------------------------------

const cursorSessions = new Map<number, string>()

/** Methods whose payload carries `sessionIds: string[]`, where an empty list does NOT mean "all". */
const SESSION_LIST_METHODS = new Set([
  'getMessageCounts', 'getSessionMessageCounts', 'getSessionMessageTypeStatsBatch', 'getSessionMessageDateCountsBatch',
  'getAggregateStats', 'getAvailableYears', 'getAnnualReportStats', 'getAnnualReportExtras', 'getDisplayNames',
])

function denied(error = DENIED): any {
  return { success: false, error }
}

export async function guardWorkerCall<T>(
  locks: PrivacyLockService,
  type: string,
  payload: any,
  invoke: (payload: any) => Promise<T>,
): Promise<T> {
  if (type === 'closeMessageCursor') cursorSessions.delete(Number(payload?.cursor))
  // Track every cursor, including ones opened before the first lock was created.
  if (type === 'openMessageCursor') {
    const id = String(payload?.sessionId || '').trim()
    if (!isOwnerRead() && locks.isSessionLocked(id)) return denied()
    const opened: any = await invoke(payload)
    if (opened?.cursor !== undefined) cursorSessions.set(Number(opened.cursor), id)
    return opened
  }
  if (!locks.hasAnyLock()) return invoke(payload)
  // Locked chats leave every session list, including the user's own.
  if (type === 'getSessions') {
    const result: any = await invoke(payload)
    if (result?.success && Array.isArray(result.sessions)) {
      const locked = locks.lockedSessionIds()
      result.sessions = result.sessions.filter((row: any) => !locked.has(rowSessionId(row))).map((row: any) => locks.withoutLockedPreview(row))
    }
    return result
  }
  if (isOwnerRead()) return invoke(payload)

  const p = payload && typeof payload === 'object' ? { ...payload } : payload
  const sessionId = type === 'fetchMessageBatch' ? cursorSessions.get(Number(p?.cursor)) || ''
    : String(p?.sessionId ?? p?.chatroomId ?? p?.options?.sessionId ?? '').trim()
  if (type === 'fetchMessageBatch' && !sessionId) return denied()
  if (type === 'getVoiceData' && locks.blocksMedia(sessionId, p.localId, p.createTime, p.svrId)) return denied(MESSAGE_DENIED)
  if (sessionId && locks.isSessionLocked(sessionId)) return denied()

  if (SESSION_LIST_METHODS.has(type) && Array.isArray(p?.sessionIds) && p.sessionIds.length > 0) {
    // getDisplayNames takes usernames: names of locked contacts are still contacts, so keep them.
    if (type !== 'getDisplayNames') {
      const kept = p.sessionIds.filter((id: unknown) => !locks.isSessionLocked(id))
      if (kept.length === 0) return denied()
      p.sessionIds = kept
    }
  }
  if (type === 'getMyFootprintStats' && p?.options) {
    const options = { ...p.options }
    for (const key of ['privateSessionIds', 'groupSessionIds']) {
      if (Array.isArray(options[key])) options[key] = options[key].filter((id: unknown) => !locks.isSessionLocked(id))
    }
    p.options = options
  }
  if (type === 'getVoiceDataBatch' && Array.isArray(p?.requests)) {
    const indices: number[] = []
    p.requests = p.requests.filter((request: any, index: number) => {
      if (locks.isSessionLocked(request?.session_id) ||
          locks.blocksMedia(request?.session_id, request?.local_id, request?.create_time, request?.svr_id)) return false
      indices.push(index)
      return true
    })
    if (!indices.length) return denied()
    const batch: any = await invoke(p)
    if (Array.isArray(batch?.rows)) batch.rows = batch.rows.map((row: any) => ({ ...row, index: indices[row.index] }))
    return batch
  }
  if (type === 'getMediaStream' && p?.options?.sessionId && locks.isSessionLocked(p.options.sessionId)) return denied()
  let sqlSession = ''
  if (type === 'execQuery') {
    const sql = String(p?.sql || '').toLowerCase()
    if (sql.includes('_weport_soft_block_vault_')) return denied()
    if (locks.lockedTableNames().some((table) => sql.includes(table))) return denied()
    if (sql.includes('msg_')) {
      const sessions = Object.keys(locks.account().messages).filter(id =>
        sql.includes('msg_' + createHash('md5').update(id).digest('hex')))
      if (sessions.length > 1) return denied()
      sqlSession = sessions[0] || ''
    }
  }

  const result: any = await invoke(p)
  if (!result || typeof result !== 'object' || result.success === false) return result

  const owningSession = sessionId || sqlSession
  if (owningSession && locks.isSessionLocked(owningSession)) return denied()
  for (const field of ['rows', 'messages', 'items']) {
    if (!Array.isArray(result[field])) continue
    if (owningSession) result[field] = locks.applyToMessages(owningSession, result[field], false)
    else {
      result[field] = result[field].filter((row: any) => {
        const id = rowSessionId(row)
        if (!id) return true
        if (locks.isSessionLocked(id)) return false
        const ref = rowRef(row)
        return !ref || !locks.isMessageLocked(id, ref)
      })
    }
  }
  if (type === 'getMessageById' && result.message) {
    const ref = rowRef(result.message)
    if (sessionId && ref && locks.isMessageLocked(sessionId, ref)) return denied(MESSAGE_DENIED)
  }
  if (type === 'getMessageByServerId' && result.row) {
    const ref = rowRef(result.row)
    if (sessionId && ref && locks.isMessageLocked(sessionId, ref)) return denied(MESSAGE_DENIED)
  }
  return result
}

// ---------------------------------------------------------------------------
// chatService guard
// ---------------------------------------------------------------------------

type AnyFn = (...args: any[]) => Promise<any>

/** Methods returning `{ messages }` for the session in argument `index`. */
const MESSAGE_LIST_METHODS: Array<[string, number]> = [
  ['getMessages', 0], ['getLatestMessages', 0], ['getMessagesAround', 0], ['getNewMessages', 0],
  ['getCachedSessionMessages', 0], ['getAllVoiceMessages', 0], ['getAllImageMessages', 0],
]
/** Methods reading one session's data; argument 0 is the session id. Denied for locked chats (non-owner). */
const SESSION_READ_METHODS = [
  'getImageData', 'getVoiceData', 'getVoiceTranscript', 'getMessageDates', 'getMessageDateCounts',
  'getSessionDetail', 'getSessionDetailFast', 'getSessionDetailExtra', 'resolveVoiceCache',
]
/** Methods taking a message identity `{ sessionId, localId, ts }` as argument 0. */
const IDENTITY_METHODS = ['getMessageByIdentity', 'getImageDataByIdentity', 'getMessageReferences', 'getVideoData', 'getFileData']

export function installChatServiceGuards(target: any, locks: PrivacyLockService): void {
  if (!target || target.__privacyGuarded) return
  Object.defineProperty(target, '__privacyGuarded', { value: true })
  const wrap = (name: string, guard: (original: AnyFn, args: any[]) => Promise<any>) => {
    const original = target[name]
    if (typeof original !== 'function') return
    target[name] = function guarded(this: unknown, ...args: any[]) {
      const self = this ?? target
      if (!locks.hasAnyLock()) return original.apply(self, args)
      return guard((...a: any[]) => original.apply(self, a), args)
    }
  }

  for (const name of ['getSessions', 'getAntiRevokeSessions']) {
    wrap(name, async (original, args) => {
      const result = await original(...args)
      if (result?.success && Array.isArray(result.sessions)) {
        result.sessions = result.sessions.filter((row: any) => !locks.isSessionLocked(rowSessionId(row))).map((row: any) => locks.withoutLockedPreview(row))
      }
      return result
    })
  }

  for (const [name, index] of MESSAGE_LIST_METHODS) {
    wrap(name, async (original, args) => {
      const sessionId = String(args[index] ?? '').trim()
      const owner = isOwnerRead()
      if (!owner && locks.isSessionLocked(sessionId)) return denied()
      const result = await original(...args)
      if (result?.success && Array.isArray(result.messages)) result.messages = locks.applyToMessages(sessionId, result.messages, owner)
      return result
    })
  }

  wrap('getSoftBlockMessages', async (original, args) => {
    const session = String(args[0] || '')
    const owner = Boolean(session) && isOwnerRead()
    if (!owner && locks.isSessionLocked(session)) return denied()
    const result = await original(...args)
    if (result?.success) result.messages = result.messages.flatMap((row: any) => {
      const id = rowSessionId(row)
      if (!id || (session && id !== session) || (!owner && locks.isSessionLocked(id))) return []
      return locks.applyToMessages(id, [row], owner)
    })
    return result
  })

  wrap('searchMessages', async (original, args) => {
    const sessionId = String(args[1] ?? '').trim()
    const owner = isOwnerRead()
    if (!owner && sessionId && locks.isSessionLocked(sessionId)) return denied()
    const result = await original(...args)
    if (result?.success && Array.isArray(result.messages)) {
      result.messages = result.messages
        // A search across all chats never reveals a locked chat, even to the owner (locked chats are opened from Settings).
        .filter((row: any) => (owner && sessionId) || !locks.isSessionLocked(rowSessionId(row) || sessionId))
        .flatMap((row: any) => locks.applyToMessages(rowSessionId(row) || sessionId, [row], owner))
    }
    return result
  })

  wrap('getResourceMessages', async (original, args) => {
    const owner = isOwnerRead()
    const result = await original(...args)
    if (result?.success && Array.isArray(result.messages)) {
      result.messages = result.messages
        .filter((row: any) => !locks.isSessionLocked(rowSessionId(row)))
        .flatMap((row: any) => locks.applyToMessages(rowSessionId(row), [row], owner))
    }
    return result
  })

  for (const name of SESSION_READ_METHODS) {
    wrap(name, async (original, args) => {
      if (!isOwnerRead() && locks.isSessionLocked(args[0])) return denied()
      if (!isOwnerRead() && ['getVoiceData', 'getVoiceTranscript', 'getImageData'].includes(name) &&
          locks.blocksMedia(args[0], args[1], name === 'getImageData' ? undefined : args[2], name === 'getVoiceTranscript' ? args[5] : args[3])) return denied(MESSAGE_DENIED)
      return original(...args)
    })
  }

  wrap('getMessageById', async (original, args) => {
    const owner = isOwnerRead()
    if (!owner && locks.isSessionLocked(args[0])) return denied()
    const result = await original(...args)
    const ref = rowRef(result?.message)
    if (result?.success && ref && locks.isMessageLocked(String(args[0]), ref)) {
      if (!owner) return denied(MESSAGE_DENIED)
      result.message = { ...result.message, privacyLocked: true }
    }
    return result
  })

  for (const name of IDENTITY_METHODS) {
    wrap(name, async (original, args) => {
      const identity = args[0] || {}
      const sessionId = String(identity.sessionId ?? '').trim()
      const owner = isOwnerRead()
      if (!owner) {
        if (locks.isSessionLocked(sessionId)) return denied()
        if (identity.idKind === 'server'
          ? locks.isMessageLocked(sessionId, { localId: '', serverId: identity.localId, createTime: identity.ts })
          : locks.blocksMedia(sessionId, identity.localId, identity.ts)) return denied(MESSAGE_DENIED)
      }
      const result = await original(...args)
      const ref = rowRef(result?.message)
      if (result?.success && ref && locks.isMessageLocked(sessionId, ref)) {
        if (!owner) return denied(MESSAGE_DENIED)
        result.message = { ...result.message, privacyLocked: true }
      }
      if (Array.isArray(result?.messages)) result.messages = locks.applyToMessages(sessionId, result.messages, owner)
      return result
    })
  }

  for (const name of ['getSessionMessageCounts', 'getExportSessionStats']) {
    wrap(name, async (original, args) => {
      if (Array.isArray(args[0])) args = [args[0].filter((id: unknown) => !locks.isSessionLocked(id)), ...args.slice(1)]
      return original(...args)
    })
  }
}

/** Search hits (`{ sessionId, localId, ts(ms) }`): locked chats and messages never appear, in any context. */
export function filterSearchHits<T extends { sessionId?: string; localId?: string | number; ts?: number; idKind?: string }>(locks: PrivacyLockService, hits: T[]): T[] {
  if (!locks.hasAnyLock() || !Array.isArray(hits)) return hits
  return hits.filter((hit) => {
    const sessionId = String(hit?.sessionId || '')
    if (locks.isSessionLocked(sessionId)) return false
    // Search hits always carry milliseconds.
    const createTime = Math.floor((Number(hit.ts) || 0) / 1000)
    const ref = hit.idKind === 'server'
      ? { localId: '', createTime, serverId: hit.localId }
      : { localId: hit.localId ?? '', createTime }
    return !locks.isMessageLocked(sessionId, ref)
  })
}

let instance: PrivacyLockService | null = null

/** Main-process singleton. Created lazily so worker threads that never call it need no config store. */
export function privacyLocks(): PrivacyLockService {
  return instance ??= new PrivacyLockService(null)
}

/** Test hook. */
export function setPrivacyLocksForTest(service: PrivacyLockService | null): void {
  instance = service
}
