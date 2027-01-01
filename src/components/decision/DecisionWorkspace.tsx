import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, Download, ListChecks, Loader2, Play, RotateCcw, Square } from 'lucide-react'
import { Virtuoso } from 'react-virtuoso'
import type { DecisionHit, DecisionRun, DecisionRunMeta, DecisionSpec } from '../../../electron/services/decision/decisionRunService'
import { translateNow } from '../../i18n/runtime'
import { useLiveTask } from '../../hooks/useLiveTask'
import { LIVE_TASK } from '../../utils/liveTask'
import { loadReferenceCandidates } from '../../utils/sessionCandidates'
import { MultiPicker, type MultiPickerItem } from '../ui/MultiPicker'
import { pushToast } from '../ui/ToastStack'
import { DecisionNotice, STRICTNESS, useDecisionStatus } from './DecisionService'
import './decision.css'

const MAX_SESSIONS = 50
const CRITERIA = ['提到金钱、付款或费用', '包含具体的时间安排或约定', '请求我做某件事', '包含地址、电话或证件等个人信息', '表达不满或情绪低落', '推荐了书籍、电影、餐厅或商品']
const LABEL_SETS = [
  { name: '话题', labels: ['工作学习：与项目、会议、课程、考试有关', '金钱往来：付款、借款、报销、价格', '出行安排：见面、旅行、交通、时间地点', '生活闲聊：日常分享、问候、玩笑'] },
  { name: '情绪', labels: ['积极：高兴、感谢、期待', '中性：陈述事实，没有明显情绪', '消极：难过、生气、焦虑、不满'] },
  { name: '意图', labels: ['提问：希望得到回答', '请求：希望对方做某事', '告知：说明情况或通知', '回应：确认、同意或拒绝'] },
]
/** 预设会填进输入框，必须是界面语言的文字，而不是翻译前的原文。 */
const labelText = (set: { labels: string[] }) => set.labels.map(translateNow).join('\n')
type RangePreset = '7' | '30' | '365' | 'all' | 'custom'

export interface DecisionMessageTarget { sessionId: string; sessionName: string; localId: string; ts: number; snippet: string }

/** 切到阅读器再回来时面板会重建；所选结果与未提交的表单留在模块里。 */
const remembered: { account: string; runId: string | null; draft: Draft | null } = { account: '', runId: null, draft: null }

interface Draft {
  mode: DecisionSpec['mode']
  criterion: string
  labels: string
  sessions: Set<string>
  preset: RangePreset
  start: string
  end: string
  sender: DecisionSpec['sender']
}
const emptyDraft = (): Draft => ({ mode: 'filter', criterion: '', labels: labelText(LABEL_SETS[0]), sessions: new Set(), preset: '30', start: '', end: '', sender: 'all' })

const dayStart = (value: string) => Math.floor(new Date(`${value}T00:00:00`).getTime() / 1000)
const dayEnd = (value: string) => Math.floor(new Date(`${value}T23:59:59`).getTime() / 1000)
const pad = (value: number) => String(value).padStart(2, '0')
const dayText = (seconds: number) => { const d = new Date(seconds * 1000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
const minuteText = (seconds: number) => { const d = new Date(seconds * 1000); return `${dayText(seconds)} ${pad(d.getHours())}:${pad(d.getMinutes())}` }

export function useDecisionRuns(accountId: string, enabled: boolean) {
  if (remembered.account !== accountId) Object.assign(remembered, { account: accountId, runId: null, draft: null })
  const [runs, setRuns] = useState<DecisionRunMeta[]>([])
  const [activeId, setActive] = useState<string | null>(remembered.runId)
  const phase = useLiveTask(LIVE_TASK.decision).status
  const refresh = useCallback(async () => {
    const result = await window.electronAPI.decision.list()
    if (result.success) setRuns(result.value)
    else pushToast('err', '读取决策记录失败', result.error)
  }, [])
  useEffect(() => { if (enabled) void refresh().catch((error) => pushToast('err', '读取决策记录失败', String(error))) }, [enabled, refresh, phase])
  const select = useCallback((id: string | null) => { remembered.runId = id; setActive(id) }, [])
  const remove = useCallback(async (id: string) => {
    const result = await window.electronAPI.decision.delete(id)
    if (!result.success) return pushToast('err', '删除失败', result.error)
    if (remembered.runId === id) select(null)
    await refresh()
  }, [refresh, select])
  return { runs, activeId, select, remove, refresh }
}

type Runs = ReturnType<typeof useDecisionRuns>

export default function DecisionWorkspace({ runs, onOpenMessage }: { runs: Runs; onOpenMessage?: (target: DecisionMessageTarget) => void }) {
  const [draft, setDraftState] = useState<Draft>(() => remembered.draft || emptyDraft())
  const setDraft = (patch: Partial<Draft>) => setDraftState((prev) => (remembered.draft = { ...prev, ...patch }))
  const status = useDecisionStatus()
  const meta = runs.runs.find((run) => run.id === runs.activeId)

  const reuse = (spec: DecisionSpec) => {
    const custom = Boolean(spec.from || spec.to)
    setDraft({
      mode: spec.mode, criterion: spec.criterion, labels: spec.labels || labelText(LABEL_SETS[0]), sender: spec.sender,
      sessions: new Set(spec.sessions.map((item) => item.id)),
      preset: custom ? 'custom' : 'all', start: spec.from ? dayText(spec.from) : '', end: dayText(spec.to || Date.now() / 1000),
    })
    runs.select(null)
  }

  return (
    <main className="ai-main decision-main">
      <div className="ai-topbar">
        <h1>{runs.activeId && meta ? <span translate="no">{meta.title}</span> : '新建决策'}</h1>
        <em className="experimental-badge">实验功能</em>
        {status && <div className="ai-topbar-meta"><span className="ai-meter ai-meter-model" title="当前决策模型"><b translate="no">{status.model}</b></span></div>}
      </div>
      {runs.activeId
        ? <DecisionResult key={runs.activeId} id={runs.activeId} onReuse={reuse} onOpenMessage={onOpenMessage} onSettled={runs.refresh} onMissing={() => runs.select(null)} />
        : <DecisionForm draft={draft} setDraft={setDraft} status={status} onStarted={(id) => { runs.select(id); void runs.refresh() }} />}
    </main>
  )
}

function DecisionForm({ draft, setDraft, status, onStarted }: {
  draft: Draft
  setDraft: (patch: Partial<Draft>) => void
  status: ReturnType<typeof useDecisionStatus>
  onStarted: (id: string) => void
}) {
  const [sessions, setSessions] = useState<MultiPickerItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [starting, setStarting] = useState(false)
  const running = useLiveTask(LIVE_TASK.decision).status === 'running'
  const change = (patch: Partial<Draft>) => { setError(''); setDraft(patch) }

  useEffect(() => {
    let active = true
    void loadReferenceCandidates(() => window.electronAPI.chat.getSessions()).then((result) => {
      if (!active) return
      setSessions(result.candidates.filter((item) => item.kind !== 'official').map(({ id, label, avatarUrl }) => ({ id, label, avatarUrl })))
      setLoadError(result.ok ? '' : result.error || '读取会话列表失败')
      setLoading(false)
    })
    return () => { active = false }
  }, [])

  const start = async () => {
    const now = Math.floor(Date.now() / 1000)
    const custom = draft.preset === 'custom'
    if (custom && (!draft.start || !draft.end)) return setError('请选择完整的自定义时间范围')
    const names = new Map(sessions.map((item) => [item.id, item.label]))
    setStarting(true)
    setError('')
    try {
      const result = await window.electronAPI.decision.start({
        mode: draft.mode, criterion: draft.criterion, labels: draft.mode === 'classify' ? draft.labels : '', sender: draft.sender,
        // 已锁定或已删除的会话不在当前列表里，重新使用旧条件时自动去掉。
        sessions: [...draft.sessions].filter((id) => names.has(id)).map((id) => ({ id, name: names.get(id)! })),
        from: custom ? dayStart(draft.start) : draft.preset === 'all' ? 0 : now - Number(draft.preset) * 86_400,
        to: custom ? dayEnd(draft.end) : 0,
      })
      if (result.success) onStarted(result.value)
      else setError(result.error)
    } catch (failure) {
      setError(String(failure))
    } finally {
      setStarting(false)
    }
  }

  return (
    <div className="decision-scroll">
      <form className="decision-form" onSubmit={(event) => { event.preventDefault(); void start() }}>
        <p className="ui-help">决策模型逐条判断聊天记录，返回每条消息的匹配度或类别，不生成文字。适合从大量消息中找出符合条件的内容。</p>
        <div className="ui-field" role="group" aria-label="判断方式">
          <span>判断方式</span>
          <div className="ui-segmented">
            <button type="button" aria-pressed={draft.mode === 'filter'} onClick={() => change({ mode: 'filter' })}>按条件筛选</button>
            <button type="button" aria-pressed={draft.mode === 'classify'} onClick={() => change({ mode: 'classify' })}>按类别归类</button>
          </div>
        </div>
        {draft.mode === 'filter' ? (
          <div className="ui-field">
            <label htmlFor="decision-criterion">筛选条件</label>
            <textarea id="decision-criterion" className="ui-input" rows={2} maxLength={500} placeholder="描述需要找出的消息，例如：答应过要做但还没有确认完成的事"
              value={draft.criterion} onChange={(event) => change({ criterion: event.target.value })} />
            <div className="decision-presets">
              {CRITERIA.map((text) => <button key={text} type="button" className="chip" data-active={draft.criterion === translateNow(text)} onClick={() => change({ criterion: translateNow(text) })}>{text}</button>)}
            </div>
          </div>
        ) : (
          <div className="ui-field">
            <label htmlFor="decision-labels">类别</label>
            <textarea id="decision-labels" className="ui-input" rows={5} maxLength={3000} value={draft.labels} onChange={(event) => change({ labels: event.target.value })} />
            <p className="ui-help">每行一个类别，冒号后可补充说明，最多 12 个。都不合适的消息会标为“未归类”。</p>
            <div className="decision-presets">
              {LABEL_SETS.map((set) => <button key={set.name} type="button" className="chip" data-active={draft.labels === labelText(set)} onClick={() => change({ labels: labelText(set) })}>{set.name}</button>)}
            </div>
          </div>
        )}
        <div className="ui-field">
          <span>会话</span>
          <MultiPicker items={sessions} selected={draft.sessions} onChange={(next) => change({ sessions: next })} max={MAX_SESSIONS}
            loading={loading} searchLabel="搜索会话" emptyText={loadError || '没有可选的会话，请先连接微信'} />
        </div>
        <div className="decision-pair">
          <div className="ui-field" role="group" aria-label="时间范围">
            <span>时间范围</span>
            <div className="ui-segmented">
              {([['7', '最近 7 天'], ['30', '最近 30 天'], ['365', '最近一年'], ['all', '全部时间'], ['custom', '自定义']] as const).map(([value, label]) =>
                <button key={value} type="button" aria-pressed={draft.preset === value} onClick={() => change({ preset: value })}>{label}</button>)}
            </div>
          </div>
          <div className="ui-field" role="group" aria-label="发送者">
            <span>发送者</span>
            <div className="ui-segmented">
              {([['all', '所有人'], ['others', '对方'], ['me', '我']] as const).map(([value, label]) =>
                <button key={value} type="button" aria-pressed={draft.sender === value} onClick={() => change({ sender: value })}>{label}</button>)}
            </div>
          </div>
        </div>
        {draft.preset === 'custom' && <div className="decision-dates">
          <label className="ui-field">开始日期<input className="ui-input" type="date" max={draft.end || undefined} value={draft.start} onChange={(event) => change({ start: event.target.value })} /></label>
          <label className="ui-field">结束日期<input className="ui-input" type="date" min={draft.start || undefined} value={draft.end} onChange={(event) => change({ end: event.target.value })} /></label>
        </div>}
        <DecisionNotice status={status} content="messages" />
        {error && <p className="wp-error" role="alert">{error}</p>}
        <div className="decision-submit">
          <button type="submit" className="primary-btn" disabled={!status || !!status.error || starting || running || !draft.sessions.size || (draft.mode === 'filter' ? !draft.criterion.trim() : !draft.labels.trim())}>
            {starting ? <Loader2 size={14} className="spin" /> : <Play size={14} />}开始判断
          </button>
          <span className="ui-help">{running ? '已有决策任务正在运行，完成或停止后可开始新的任务。' : '每次最多判断 20,000 条文字消息，超出时优先判断较新的消息。'}</span>
        </div>
      </form>
    </div>
  )
}

const STATUS_TEXT: Record<DecisionRunMeta['status'], string> = { running: '正在判断', done: '已完成', failed: '未完成', aborted: '已停止' }
const UNLABELED = '未归类'

function DecisionResult({ id, onReuse, onOpenMessage, onMissing, onSettled }: {
  id: string
  onSettled: () => void
  onReuse: (spec: DecisionSpec) => void
  onOpenMessage?: (target: DecisionMessageTarget) => void
  onMissing: () => void
}) {
  const [run, setRun] = useState<DecisionRun | null>(null)
  const [threshold, setThreshold] = useState(0.5)
  const [sort, setSort] = useState<'time' | 'score'>('time')
  const [label, setLabel] = useState<string | null>(null)
  const [error, setError] = useState('')
  const task = useLiveTask(LIVE_TASK.decision)
  // 任务可能在快照到达之前就结束了，因此以读到的结果为准，不只看任务状态。
  const live = run?.status === 'running' || (task.status === 'running' && task.detail?.runId === id)

  useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const next = await window.electronAPI.decision.get(id)
        if (!active) return
        if (next) { setRun(next); setError('') } else onMissing()
      } catch (failure) {
        if (active) setError(String(failure))
      }
    }
    void load()
    const timer = live ? window.setInterval(() => void load(), 1500) : undefined
    // 锁定聊天或消息后立即重读：主进程返回的结果已去掉锁定内容。
    const unsubscribe = window.electronAPI.privacy?.onChanged(() => void load())
    return () => { active = false; window.clearInterval(timer); unsubscribe?.() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, live])
  const settled = run ? run.status !== 'running' : false
  useEffect(() => { if (settled) onSettled() }, [settled, onSettled])

  const classify = run?.spec.mode === 'classify'
  const counts = useMemo(() => {
    const map = new Map<string, number>()
    if (classify) for (const hit of run!.hits) map.set(hit.label || UNLABELED, (map.get(hit.label || UNLABELED) || 0) + 1)
    return [...map].sort((a, b) => b[1] - a[1])
  }, [run, classify])
  const hits = useMemo(() => {
    const list = (run?.hits || []).filter((hit) => classify ? !label || (hit.label || UNLABELED) === label : hit.score >= threshold)
    return list.sort((a, b) => (sort === 'score' ? b.score - a.score : 0) || b.createTime - a.createTime)
  }, [run, classify, label, threshold, sort])

  if (!run) return <div className="decision-scroll"><p className="ai-notice" role="status">{error || '正在读取结果…'}</p></div>

  const processed = run.judged + run.undecided
  const running = run.status === 'running'
  const { spec } = run
  const range = spec.from || spec.to ? `${spec.from ? dayText(spec.from) : '最早'} 至 ${dayText(spec.to || run.createdAt / 1000)}` : '全部时间'
  const exportCsv = async () => {
    const result = await window.electronAPI.decision.export(id, classify ? 0 : threshold).catch((failure) => ({ success: false, error: String(failure) }) as { success: boolean; canceled?: boolean; error?: string })
    if (result.success) pushToast('ok', '已导出决策结果')
    else if (!result.canceled) pushToast('err', '导出失败', result.error)
  }

  return (
    <div className="decision-result">
      <header className="decision-summary">
        <div className="decision-summary-row">
          <span className="decision-status" data-status={run.status}>{running && <Loader2 size={12} className="spin" />}{STATUS_TEXT[run.status]}</span>
          <span translate="no" title={spec.sessions.map((item) => item.name).join('、')}>{spec.sessions[0]?.name}</span>
          {spec.sessions.length > 1 && <span>{`等 ${spec.sessions.length} 个会话`}</span>}
          <span>{range}</span>
          <div className="decision-actions">
            {running
              ? <button type="button" className="danger-btn" onClick={() => void window.electronAPI.decision.cancel()}><Square size={12} fill="currentColor" />停止</button>
              : <button type="button" className="ghost-btn" title="带着这次的条件与会话新建决策" onClick={() => onReuse(spec)}><RotateCcw size={13} />调整条件</button>}
            <button type="button" className="ghost-btn" disabled={running || !hits.length} onClick={() => void exportCsv()}><Download size={13} />导出 CSV</button>
          </div>
        </div>
        {running && <div className="progress-track"><div className="progress-fill" style={{ width: `${run.total ? Math.max(3, processed / run.total * 100) : 3}%` }} /></div>}
        <p className="ui-help">
          {run.total ? `已判断 ${processed.toLocaleString()} / ${run.total.toLocaleString()} 条文字消息` : running ? `已读取 ${run.scanned.toLocaleString()} 条消息` : '所选范围内没有可判断的文字消息'}
          {run.model && <> · <span translate="no">{run.model}</span></>}
          {run.inputTokens > 0 && ` · ${run.inputTokens.toLocaleString()} Token`}
        </p>
        {run.error && <p className="wp-error" role="alert">{run.error}</p>}
        {run.fallbackReason && <p className="decision-warning">OpenCode 密钥未能使用（{run.fallbackReason}），已改用免费模型。</p>}
        {run.truncated && <p className="decision-warning">消息超过单次上限，只判断了每个会话中较新的部分。可缩小时间范围后分次运行。</p>}
        {run.undecided > 0 && <p className="decision-warning">{`${run.undecided} 条消息没有得到结论，未计入结果。`}</p>}
        {run.failedSessions.length > 0 && <p className="decision-warning">部分会话未能完整读取：<span translate="no">{run.failedSessions.join('、')}</span></p>}
        <div className="decision-toolbar">
          {classify ? (
            <div className="decision-presets" role="group" aria-label="类别筛选">
              <button type="button" className="chip" data-active={!label} onClick={() => setLabel(null)}>全部 <b>{run.hits.length.toLocaleString()}</b></button>
              {counts.map(([name, count]) => <button key={name} type="button" className="chip" data-active={label === name} onClick={() => setLabel(name)}>
                {name === UNLABELED ? <span>未归类</span> : <span translate="no">{name}</span>} <b>{count.toLocaleString()}</b>
              </button>)}
            </div>
          ) : <>
            <strong role="status">{`${hits.length.toLocaleString()} 条符合`}</strong>
            <div className="decision-strictness" role="group" aria-label="严格度">
              <span>严格度</span>
              <div className="ui-segmented">{STRICTNESS.map(({ value, label: text }) => <button key={value} type="button" aria-pressed={threshold === value} onClick={() => setThreshold(value)}>{text}</button>)}</div>
            </div>
          </>}
          <div className="ui-segmented decision-sort" role="group" aria-label="排序方式">
            <button type="button" aria-pressed={sort === 'time'} onClick={() => setSort('time')}>按时间</button>
            <button type="button" aria-pressed={sort === 'score'} onClick={() => setSort('score')}>{classify ? '按置信度' : '按匹配度'}</button>
          </div>
        </div>
      </header>
      {hits.length ? (
        <Virtuoso className="decision-list" data={hits} computeItemKey={(_index, hit) => `${hit.sessionId}:${hit.localId}:${hit.createTime}`}
          itemContent={(_index, hit) => <HitRow hit={hit} showSession={spec.sessions.length > 1} classify={classify} onOpen={onOpenMessage} />} />
      ) : <div className="decision-empty">
        <ListChecks size={22} strokeWidth={1.6} />
        <p>{running ? '符合条件的消息会显示在这里' : classify || !run.hits.length ? '没有符合条件的消息' : '当前严格度下没有符合的消息，可尝试放宽严格度'}</p>
      </div>}
    </div>
  )
}

function HitRow({ hit, showSession, classify, onOpen }: { hit: DecisionHit; showSession: boolean; classify?: boolean; onOpen?: (target: DecisionMessageTarget) => void }) {
  const percent = Math.round(hit.score * 100)
  return (
    <div className="decision-hit-wrap">
      <button type="button" className="decision-hit" title="在聊天阅读中查看上下文"
        onClick={() => onOpen?.({ sessionId: hit.sessionId, sessionName: hit.sessionName, localId: hit.localId, ts: hit.createTime, snippet: hit.text.slice(0, 200) })}>
        <span className="decision-hit-head">
          {hit.sender === '我' ? <b>我</b> : <b translate="no">{hit.sender}</b>}
          {showSession && hit.sessionName !== hit.sender && <span translate="no">{hit.sessionName}</span>}
          <time dateTime={new Date(hit.createTime * 1000).toISOString()}>{minuteText(hit.createTime)}</time>
          {classify && (hit.label ? <em translate="no">{hit.label}</em> : <em data-none="true">未归类</em>)}
          <span className="decision-score" title={classify ? '置信度' : '匹配度'}><i style={{ width: `${percent}%` }} /><b>{percent}%</b></span>
          <ArrowUpRight size={13} aria-hidden="true" />
        </span>
        <span className="decision-hit-text" translate="no">{hit.text}</span>
      </button>
    </div>
  )
}
