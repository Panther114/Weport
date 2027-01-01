import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Info,
  Loader2,
  MessageCircleOff,
  RefreshCw,
  Search,
  Undo2,
  ArrowUpRight,
  UserRoundPlus,
  Users,
  EyeOff,
  X,
} from 'lucide-react'
import { Avatar } from '../Avatar'
import { WorkspaceDialog } from '../ui/WorkspaceDialog'
import './softBlock.scss'

const api = window.electronAPI
type ToastKind = 'ok' | 'err' | 'info'
type GroupMember = { username: string; displayName: string; avatarUrl?: string; isOwner?: boolean }
type SoftBlockState = Awaited<ReturnType<typeof api.softBlock.getState>>
type SoftBlockCandidate = SoftBlockState['candidates'][number]
type SoftBlockRule = SoftBlockState['rules'][number]
type SoftBlockMessage = Awaited<ReturnType<typeof api.softBlock.messages>>['messages'][number]
type EnableTarget = { username: string; displayName: string; avatarUrl?: string }
type Scope = 'all' | 'private' | 'group'

const softBlockApi = api.softBlock

interface SoftBlockPageProps {
  onOpen: (target: { sessionId: string; sessionName: string; ts: number; messageKey: string }) => void
  accountId?: string
  onToast: (kind: ToastKind, title: string, body?: string, duration?: number) => void
}

const PAGE_SIZE = 40
const MESSAGE_PAGE_SIZE = 20
/** Day heading: 今天 / 昨天, otherwise a numeric date that reads the same in every language. */
function formatDay(seconds: number): string {
  const ms = messageTimeMs(seconds)
  if (!ms) return ''
  const date = new Date(ms)
  const today = new Date()
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() -
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / 86_400_000)
  if (days === 0) return '今天'
  if (days === 1) return '昨天'
  return formatMessageTime(seconds).slice(date.getFullYear() === today.getFullYear() ? 5 : 0, 10)
}

function messageTimeMs(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0
  return seconds > 1e12 ? seconds : seconds * 1000
}

function formatMessageTime(seconds: number): string {
  const ms = messageTimeMs(seconds)
  if (!ms) return ''
  try {
    const date = new Date(ms)
    const pad = (value: number) => String(value).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  } catch {
    return ''
  }
}

function messageDateTime(seconds: number): string | undefined {
  const ms = messageTimeMs(seconds)
  if (!ms) return undefined
  try { return new Date(ms).toISOString() } catch { return undefined }
}

function normalizeAccountWxid(value: unknown): string {
  const raw = String(value || '').trim()
  const match = /^(wxid_[^_]+)_.+$/i.exec(raw)
  return match ? match[1] : raw
}

function matchesQuery(query: string, ...fields: Array<string | undefined>): boolean {
  if (!query) return true
  return fields.some((field) => String(field || '').toLowerCase().includes(query))
}

function Spinner({ size = 13 }: { size?: number }) {
  return <Loader2 size={size} className="sb-spin" aria-hidden="true" />
}

export default function SoftBlockPage({ accountId, onToast, onOpen }: SoftBlockPageProps) {
  const [state, setState] = useState<SoftBlockState | null>(null)
  const [initialLoading, setInitialLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [pageError, setPageError] = useState('')
  const [busy, setBusy] = useState('')
  const [query, setQuery] = useState('')
  const [source, setSource] = useState<'private' | 'group'>('private')
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [selectedGroup, setSelectedGroup] = useState<SoftBlockCandidate | null>(null)
  const [members, setMembers] = useState<GroupMember[]>([])
  const [membersLoading, setMembersLoading] = useState(false)
  const [membersError, setMembersError] = useState('')
  const [selfWxid, setSelfWxid] = useState('')
  const [enableTarget, setEnableTarget] = useState<EnableTarget | null>(null)
  const [releaseTarget, setReleaseTarget] = useState<SoftBlockRule | null>(null)
  const [dialogError, setDialogError] = useState('')
  const [scope, setScope] = useState<Scope>('all')
  const nextMessage = useRef(0)
  const [messageTarget, setMessageTarget] = useState('')
  const [messages, setMessages] = useState<SoftBlockMessage[]>([])
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [messagesMore, setMessagesMore] = useState(false)
  const [messagesError, setMessagesError] = useState('')
  const [messagesHasMore, setMessagesHasMore] = useState(false)
  const [messagesLoaded, setMessagesLoaded] = useState(false)
  const [messagesVersion, setMessagesVersion] = useState(0)
  const requestGroupRef = useRef('')
  const stateReqRef = useRef(0)
  const messageReqRef = useRef(0)
  const accountRef = useRef(accountId)
  accountRef.current = accountId

  const loadState = useCallback(async (mode: 'initial' | 'refresh' | 'silent') => {
    const requestId = ++stateReqRef.current
    if (mode === 'initial') setInitialLoading(true)
    if (mode === 'refresh') setRefreshing(true)
    try {
      const result = await softBlockApi.getState()
      if (requestId !== stateReqRef.current) return
      if (result.success) {
        setState(result)
        setPageError(result.repairError || '')
      } else {
        const message = result.error || '无法读取屏蔽列表'
        setPageError(message)
        if (mode === 'refresh') onToast('err', '刷新失败', message)
      }
    } catch (error) {
      if (requestId !== stateReqRef.current) return
      const message = String((error as Error)?.message || error)
      setPageError(message)
      if (mode === 'refresh') onToast('err', '刷新失败', message)
    } finally {
      if (requestId === stateReqRef.current) {
        if (mode === 'initial') setInitialLoading(false)
        if (mode === 'refresh') setRefreshing(false)
      }
    }
  }, [onToast])

  useEffect(() => {
    stateReqRef.current += 1
    messageReqRef.current += 1
    setState(null)
    setPageError('')
    setQuery('')
    setSource('private')
    setSelectedGroup(null)
    setMembers([])
    setMembersError('')
    setMembersLoading(false)
    setLimit(PAGE_SIZE)
    setBusy('')
    setEnableTarget(null)
    setReleaseTarget(null)
    setDialogError('')
    setScope('all')
    setMessageTarget('')
    setMessages([])
    setMessagesError('')
    setMessagesHasMore(false)
    setMessagesLoaded(false)
    setMessagesLoading(false)
    setMessagesMore(false)
    requestGroupRef.current = ''
    void loadState('initial')
  }, [accountId, loadState])

  useEffect(() => {
    let active = true
    void api.config.get('myWxid').then((value) => {
      if (active) setSelfWxid(normalizeAccountWxid(value))
    }).catch(() => { /* fall back to accountId */ })
    return () => { active = false }
  }, [accountId])

  useEffect(() => { setLimit(PAGE_SIZE) }, [query, source, selectedGroup?.username])

  const rules = state?.rules || []
  const candidates = state?.candidates || []
  const totalCaptured = state?.totalCaptured ?? rules.reduce((sum, rule) => sum + rule.capturedCount, 0)
  const blockedSet = useMemo(() => new Set(rules.map((rule) => rule.targetUsername)), [rules])
  const ruleByTarget = useMemo(() => new Map(rules.map((rule) => [rule.targetUsername, rule])), [rules])
  const candidateByUsername = useMemo(() => new Map(candidates.map((item) => [item.username, item])), [candidates])
  const selfId = selfWxid || normalizeAccountWxid(accountId)
  const normalizedQuery = query.trim().toLowerCase()

  const privateCandidates = useMemo(
    () => candidates.filter(item => item.kind === 'private' && item.username !== selfId),
    [candidates, selfId]
  )
  const groupCandidates = useMemo(
    () => candidates.filter((item) => item.kind === 'group'),
    [candidates]
  )
  const filteredPrivate = useMemo(
    () => privateCandidates.filter((item) => matchesQuery(normalizedQuery, item.displayName, item.username)),
    [privateCandidates, normalizedQuery]
  )
  const filteredGroups = useMemo(
    () => groupCandidates.filter((item) => matchesQuery(normalizedQuery, item.displayName, item.username)),
    [groupCandidates, normalizedQuery]
  )
  const visibleMembers = useMemo(
    () => members.filter((member) => matchesQuery(normalizedQuery, member.displayName, member.username)),
    [members, normalizedQuery]
  )

  const selectedRule = ruleByTarget.get(messageTarget)

  useEffect(() => {
    if (messageTarget && !ruleByTarget.has(messageTarget)) {
      setMessageTarget('')
    }
  }, [messageTarget, ruleByTarget])

  useEffect(() => api.privacy.onChanged(() => {
    messageReqRef.current += 1
    setMessages([])
    setMessagesVersion(value => value + 1)
    void loadState('silent')
  }), [loadState])

  const fetchMessages = useCallback(async (offset: number, append: boolean, target: string | undefined) => {
    const requestId = append ? messageReqRef.current : ++messageReqRef.current
    const accountAtStart = accountRef.current
    if (!append) {
      setMessagesLoading(true)
      setMessagesError('')
      setMessages([])
      setMessagesHasMore(false)
      setMessagesLoaded(false)
    } else {
      setMessagesMore(true)
    }
    try {
      const result = await softBlockApi.messages(offset, MESSAGE_PAGE_SIZE, target, scope)
      if (requestId !== messageReqRef.current || accountRef.current !== accountAtStart) return
      if (!result.success) throw new Error(result.error || '无法读取已拦截的消息')
      nextMessage.current = result.nextOffset
      const rows = Array.isArray(result.messages) ? result.messages : []
      setMessages(prev => append ? [...prev, ...rows.filter(row => !prev.some(item => item.id === row.id))] : rows)
      setMessagesHasMore(Boolean(result.hasMore))
      setMessagesLoaded(true)
    } catch (error) {
      if (requestId !== messageReqRef.current || accountRef.current !== accountAtStart) return
      setMessagesError(String((error as Error)?.message || error))
      setMessagesLoaded(true)
      if (append) setMessagesHasMore(false)
    } finally {
      if (requestId === messageReqRef.current) {
        setMessagesLoading(false)
        setMessagesMore(false)
      }
    }
  }, [scope])

  useEffect(() => {
    if (!state) return
    void fetchMessages(0, false, messageTarget || undefined)
    return () => { messageReqRef.current += 1 }
  }, [state, messageTarget, messagesVersion, fetchMessages])

  async function openGroup(group: SoftBlockCandidate) {
    requestGroupRef.current = group.username
    setSelectedGroup(group)
    setQuery('')
    setMembers([])
    setMembersError('')
    setMembersLoading(true)
    try {
      const result = await api.groupAnalytics.getGroupMembers(group.username)
      if (requestGroupRef.current !== group.username) return
      if (!result.success || !Array.isArray(result.data)) {
        throw new Error(result.error || '无法读取群成员')
      }
      const seen = new Set<string>()
      const mapped: GroupMember[] = []
      for (const raw of result.data as any[]) {
        const username = String(raw?.username || raw?.userName || raw?.user_name || '').trim()
        if (!username || seen.has(username) || username === selfId) continue
        seen.add(username)
        mapped.push({
          username,
          displayName: String(raw?.displayName || raw?.groupNickname || raw?.nickname || username).trim() || username,
          avatarUrl: raw?.avatarUrl,
          isOwner: raw?.isOwner === true,
        })
      }
      setMembers(mapped)
    } catch (error) {
      if (requestGroupRef.current !== group.username) return
      setMembersError(String((error as Error)?.message || error))
    } finally {
      if (requestGroupRef.current === group.username) setMembersLoading(false)
    }
  }

  function closeGroup() {
    requestGroupRef.current = ''
    setSelectedGroup(null)
    setMembers([])
    setMembersError('')
    setMembersLoading(false)
    setQuery('')
  }

  function askEnable(target: EnableTarget) {
    if (!target.username || blockedSet.has(target.username)) return
    setDialogError('')
    setEnableTarget({
      username: target.username,
      displayName: target.displayName || target.username,
      avatarUrl: target.avatarUrl,
    })
  }

  function askRelease(rule: SoftBlockRule) {
    setDialogError('')
    setReleaseTarget(rule)
  }

  async function confirmEnable() {
    if (!enableTarget || busy) return
    const target = enableTarget
    const accountAtStart = accountRef.current
    setBusy(`enable:${target.username}`)
    setDialogError('')
    try {
      const result = await softBlockApi.enable(target.username, target.displayName)
      if (accountRef.current !== accountAtStart) return
      if (!result.success) {
        setDialogError(result.error || '屏蔽失败，请重试。')
        return
      }
      if (result.state) setState(result.state)
      else await loadState('silent')
      setEnableTarget(null)
      onToast('ok', '已屏蔽', `${target.displayName} 的新消息不会再出现在这台电脑的微信中。`)
      if (result.warnings?.length) onToast('info', '部分聊天未能屏蔽', '可稍后点击“刷新”重试。', 6500)
    } catch (error) {
      if (accountRef.current !== accountAtStart) return
      setDialogError(String((error as Error)?.message || error))
    } finally {
      if (accountRef.current === accountAtStart) setBusy('')
    }
  }

  async function confirmRelease() {
    if (!releaseTarget || busy) return
    const target = releaseTarget
    const accountAtStart = accountRef.current
    setBusy(`disable:${target.targetUsername}`)
    setDialogError('')
    try {
      const result = await softBlockApi.disable(target.targetUsername)
      if (accountRef.current !== accountAtStart) return
      if (!result.success) {
        setDialogError(result.error || '解除失败，已拦截的消息仍保存在 Weport 中。')
        return
      }
      if (result.state) setState(result.state)
      else await loadState('silent')
      if (messageTarget === target.targetUsername) {
        setMessageTarget('')
      }
      setReleaseTarget(null)
      const restored = Number(result.restoredCount || 0)
      onToast(
        'ok',
        '已解除屏蔽',
        restored > 0
          ? `已将 ${restored} 条消息放回微信。`
          : `${target.displayName} 的新消息将恢复显示在微信中。`
      )
      if (result.warnings?.length) onToast('info', '部分消息未能放回微信', result.warnings[0], 6500)
    } catch (error) {
      if (accountRef.current !== accountAtStart) return
      setDialogError(String((error as Error)?.message || error))
    } finally {
      if (accountRef.current === accountAtStart) setBusy('')
    }
  }

  const people = selectedGroup ? visibleMembers : source === 'private' ? filteredPrivate : filteredGroups
  const choosingGroup = source === 'group' && !selectedGroup
  const placeholder = selectedGroup ? '搜索群成员' : choosingGroup ? '搜索群聊' : '搜索联系人'

  const refreshButton = (
    <button type="button" className="ghost-btn compact" onClick={() => void loadState('refresh')} disabled={refreshing || !!busy}>
      {refreshing ? <Spinner /> : <RefreshCw size={13} />}刷新
    </button>
  )

  return (
    <div className="soft-block-page">
      <aside className="sb-hero" role="note">
        <AlertTriangle size={15} />
        <p><strong>实验功能</strong>被屏蔽联系人的新消息不会进入这台电脑的微信，只保存在 Weport 中。其他人的消息偶尔也可能漏收，建议先备份微信数据。</p>
        {refreshButton}
      </aside>
      {pageError && <div className="status-warn" role="alert">{pageError}</div>}
      {initialLoading && !state ? <p role="status"><Spinner /> 正在读取屏蔽列表…</p> : state && (
        <div className="sb-grid">
          <div className="sb-contacts">
            <section className="panel sb-rules-panel" aria-label="已屏蔽的联系人">
              <header className="sb-head"><h3>已屏蔽的联系人</h3><b>{rules.length}</b></header>
              <div className="sb-scroll">
                {!rules.length && <p className="sb-empty">尚未屏蔽任何联系人</p>}
                {rules.map(rule => {
                  const selected = messageTarget === rule.targetUsername
                  const detail = rule.error || rule.warnings[0]
                  const warning = !rule.installed ? '屏蔽未生效，请点击“刷新”重试。' : detail ? '部分聊天未能屏蔽，请点击“刷新”重试。' : ''
                  return (
                    <article className="sb-rule" key={rule.targetUsername} data-selected={selected}>
                      <button type="button" className="sb-rule-select" title="只看该联系人的消息" aria-pressed={selected}
                        onClick={() => setMessageTarget(selected ? '' : rule.targetUsername)}>
                        <Avatar src={rule.avatarUrl} name={rule.displayName} username={rule.targetUsername} size={30} shape="circle" />
                        <span className="sb-detail">
                          <strong translate="no" title={rule.targetUsername}>{rule.displayName}</strong>
                          <small>{`已拦截 ${rule.capturedCount} 条消息`}</small>
                        </span>
                      </button>
                      <button type="button" className="sb-release-btn" disabled={!!busy || refreshing} onClick={() => askRelease(rule)}>解除屏蔽</button>
                      {warning && <div className="sb-note" title={detail}><AlertTriangle size={12} />{warning}</div>}
                    </article>
                  )
                })}
              </div>
            </section>
            <section className="panel sb-picker-panel" aria-label="添加屏蔽">
              <header className="sb-head">
                {selectedGroup ? <>
                  <button className="sb-back" title="返回群聊列表" aria-label="返回群聊列表" onClick={closeGroup}><ArrowLeft size={15} /></button>
                  <h3 translate="no">{selectedGroup.displayName}</h3>
                </> : <>
                  <h3>添加屏蔽</h3>
                  <div className="ui-segmented" role="group" aria-label="选择范围">
                    {(['private', 'group'] as const).map(kind => (
                      <button type="button" key={kind} aria-pressed={source === kind} onClick={() => { setSource(kind); setQuery('') }}>
                        {kind === 'private' ? '联系人' : '群成员'}
                      </button>
                    ))}
                  </div>
                </>}
              </header>
              <label className="ui-search sb-search">
                <Search size={13} /><input type="search" value={query} placeholder={placeholder} aria-label={placeholder} onChange={event => setQuery(event.target.value)} />
              </label>
              <div className="sb-scroll" key={source + selectedGroup?.username + query}>
                {membersLoading ? <p className="sb-empty"><Spinner /> 正在读取群成员…</p> :
                  membersError && selectedGroup ? <p className="sb-empty" role="alert">{membersError} <button onClick={() => void openGroup(selectedGroup)}>重试</button></p> :
                  !people.length ? <p className="sb-empty">没有找到匹配项</p> :
                  people.slice(0, limit).map(person => choosingGroup ? (
                    <button type="button" className="sb-candidate sb-group" key={person.username} onClick={() => void openGroup(person as SoftBlockCandidate)}>
                      <Avatar src={person.avatarUrl} name={person.displayName} username={person.username} size={24} shape="rounded" />
                      <strong translate="no" title={person.username}>{person.displayName}</strong>
                      <ChevronRight size={14} />
                    </button>
                  ) : (
                    <div className="sb-candidate" key={person.username}>
                      <Avatar src={person.avatarUrl} name={person.displayName} username={person.username} size={24} shape="circle" />
                      <strong translate="no" title={person.username}>{person.displayName}</strong>
                      {'isOwner' in person && person.isOwner && <small>群主</small>}
                      {blockedSet.has(person.username) ? <small className="sb-added"><Check size={12} />已屏蔽</small> :
                        <button className="sb-block-btn" disabled={!!busy || refreshing} onClick={() => askEnable(person)}>屏蔽</button>}
                    </div>
                  ))}
                {people.length > limit && <button className="sb-more" onClick={() => setLimit(n => n + PAGE_SIZE)}>加载更多 <ChevronDown size={12} /></button>}
              </div>
            </section>
          </div>
          <section className="panel sb-inbox" aria-label="已拦截的消息">
            <header className="sb-head">
              <h3>已拦截的消息</h3><b>{selectedRule?.capturedCount ?? totalCaptured}</b>
              {selectedRule && <button className="sb-tag" title="查看全部联系人" onClick={() => setMessageTarget('')}>
                <span translate="no">{selectedRule.displayName}</span><X size={12} />
              </button>}
              <div className="ui-segmented" role="group" aria-label="消息来源">
                {(['all', 'private', 'group'] as const).map(kind => (
                  <button type="button" key={kind} aria-pressed={scope === kind} onClick={() => setScope(kind)}>
                    {kind === 'all' ? '全部' : kind === 'group' ? '群聊' : '私聊'}
                  </button>
                ))}
              </div>
            </header>
            <div className="sb-scroll sb-message-list" key={messageTarget + scope} role="list" aria-label="已拦截的消息">
              {messagesError ? <p className="sb-empty" role="alert">{messagesError} <button onClick={() => setMessagesVersion(v => v + 1)}>重试</button></p> :
                messagesLoading || !messagesLoaded ? <p className="sb-empty"><Spinner /> 正在读取消息…</p> :
                !messages.length && <div className="sb-empty"><Archive size={22} /><strong>暂无消息</strong>
                  <span>{rules.length ? '被屏蔽联系人的新消息会显示在这里。' : '屏蔽联系人后，其新消息会显示在这里。'}</span></div>}
              {messages.map((message, index) => {
                const sender = ruleByTarget.get(message.targetUsername)
                const name = sender?.displayName || message.targetUsername
                const group = message.sessionId.endsWith('@chatroom')
                const sessionName = group ? candidateByUsername.get(message.sessionId)?.displayName || message.sessionId : name
                const day = formatDay(message.createTime)
                return (
                  <Fragment key={message.id}>
                    {(index === 0 || day !== formatDay(messages[index - 1].createTime)) && <div className="sb-day">{day}</div>}
                    <article className="sb-message" role="listitem">
                      <Avatar src={sender?.avatarUrl} name={name} username={message.targetUsername} size={28} shape="circle" />
                      <div className="sb-message-body">
                        <div className="sb-message-meta">
                          <strong title={message.targetUsername} translate="no">{name}</strong>
                          {group && <span className="sb-origin" title={sessionName} translate="no"><Users size={11} /><span>{sessionName}</span></span>}
                          <time title={formatMessageTime(message.createTime)} dateTime={messageDateTime(message.createTime)}>{formatMessageTime(message.createTime).slice(11)}</time>
                        </div>
                        <div className="sb-message-text" translate="no">{message.text || '（无文本内容）'}</div>
                      </div>
                      <button className="sb-open" title="在聊天阅读中查看" aria-label="在聊天阅读中查看"
                        onClick={() => onOpen({ sessionId: message.sessionId, sessionName, ts: message.createTime, messageKey: message.id })}>
                        <ArrowUpRight size={14} />
                      </button>
                    </article>
                  </Fragment>
                )
              })}
              {messagesHasMore && <button className="sb-more" disabled={messagesMore || messagesLoading}
                onClick={() => void fetchMessages(nextMessage.current, true, messageTarget || undefined)}>
                {messagesMore ? <Spinner /> : <ChevronDown size={13} />}加载更多
              </button>}
            </div>
          </section>
        </div>
      )}

      {enableTarget && (
        <WorkspaceDialog
          title="屏蔽联系人"
          icon={<MessageCircleOff size={16} />}
          className="sb-dialog"
          closeDisabled={busy === `enable:${enableTarget.username}`}
          onClose={() => { if (!busy) { setEnableTarget(null); setDialogError('') } }}
          actions={<>
            <button
              type="button"
              className="secondary-btn"
              disabled={Boolean(busy)}
              onClick={() => { setEnableTarget(null); setDialogError('') }}
            >
              取消
            </button>
            <button
              type="button"
              className="primary-btn"
              disabled={Boolean(busy)}
              onClick={() => void confirmEnable()}
            >
              {busy === `enable:${enableTarget.username}` ? <Spinner /> : <MessageCircleOff size={14} />}
              {busy === `enable:${enableTarget.username}` ? '正在屏蔽…' : '确认屏蔽'}
            </button>
          </>}
        >
          <div className="sb-dialog-person">
            <Avatar
              src={enableTarget.avatarUrl}
              name={enableTarget.displayName}
              username={enableTarget.username}
              size={40}
              shape="circle"
            />
            <div>
              <strong translate="no">{enableTarget.displayName}</strong>
              <span>对方不会收到通知，仍可正常发送消息。</span>
            </div>
          </div>
          <ul className="sb-points">
            <li>
              <span className="sb-point-icon"><EyeOff size={14} /></span>
              <div>
                <strong>新消息不再出现在这台电脑的微信中</strong>
                <span>包括私聊，以及该联系人在共同群聊中的发言。手机等其他设备不受影响。</span>
              </div>
            </li>
            <li>
              <span className="sb-point-icon"><Archive size={14} /></span>
              <div>
                <strong>消息保存在 Weport 中</strong>
                <span>可在本页或“聊天阅读”中查看，解除屏蔽后会放回微信。</span>
              </div>
            </li>
            <li data-tone="warn">
              <span className="sb-point-icon"><AlertTriangle size={14} /></span>
              <div>
                <strong>可能漏收其他消息</strong>
                <span>微信会成批保存消息。同一批中含有被屏蔽的消息时，整批消息都可能丢失且无法找回。建议先备份微信数据。</span>
              </div>
            </li>
          </ul>
          {dialogError && <div className="sb-dialog-error" role="alert"><AlertTriangle size={14} /><span>{dialogError}</span></div>}
        </WorkspaceDialog>
      )}

      {releaseTarget && (
        <WorkspaceDialog
          title="解除屏蔽"
          icon={<Undo2 size={16} />}
          className="sb-dialog"
          closeDisabled={busy === `disable:${releaseTarget.targetUsername}`}
          onClose={() => { if (!busy) { setReleaseTarget(null); setDialogError('') } }}
          actions={<>
            <button
              type="button"
              className="secondary-btn"
              disabled={Boolean(busy)}
              onClick={() => { setReleaseTarget(null); setDialogError('') }}
            >
              取消
            </button>
            <button
              type="button"
              className="primary-btn"
              disabled={Boolean(busy)}
              onClick={() => void confirmRelease()}
            >
              {busy === `disable:${releaseTarget.targetUsername}` ? <Spinner /> : <Undo2 size={14} />}
              {busy === `disable:${releaseTarget.targetUsername}`
                ? '正在解除…'
                : releaseTarget.capturedCount > 0
                  ? `解除并放回 ${releaseTarget.capturedCount} 条消息`
                  : '解除屏蔽'}
            </button>
          </>}
        >
          <div className="sb-dialog-person">
            <Avatar
              src={releaseTarget.avatarUrl}
              name={releaseTarget.displayName}
              username={releaseTarget.targetUsername}
              size={40}
              shape="circle"
            />
            <div>
              <strong translate="no">{releaseTarget.displayName}</strong>
              <span>该联系人的新消息将恢复显示在微信中。</span>
            </div>
          </div>
          <div className="sb-dialog-note" data-tone="info">
            <Info size={14} />
            <span>
              已拦截的消息会全部放回原来的聊天。
            </span>
          </div>
          <div className="sb-dialog-note">
            <AlertTriangle size={14} />
            <span>放回消息需要修改微信数据库，建议先备份微信数据。</span>
          </div>
          {dialogError && <div className="sb-dialog-error" role="alert"><AlertTriangle size={14} /><span>{dialogError}</span></div>}
        </WorkspaceDialog>
      )}
    </div>
  )
}
