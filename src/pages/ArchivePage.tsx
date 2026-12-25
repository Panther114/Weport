import { pushToast } from '../components/ui/ToastStack'
import { isOfficialSession } from '../utils/sessionKind'
import { Archive, FolderOpen, Plus } from 'lucide-react'
import { formatDateTime } from '../utils/clockTime'
import { exportDateRange } from '../utils/exportDateRange'
import '../components/v13Controls.css'
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { Virtuoso } from 'react-virtuoso'
import { ExportDateFields } from '../components/export/ExportDateFields'
import type { ArchiveAnnotations, ArchiveEntry, ArchiveManifest, ArchiveMessage, ArchiveRequest, ArchiveJob, ArchiveSchedule } from '../../electron/services/archive/types'
import { useLiveTask } from '../hooks/useLiveTask'
import './archive.css'

const mediaStatusLabel: Record<string, string> = { original: '原图', display: '显示版', thumbnail: '缩略图', available: '本地文件', 'missing-locally': '本地未下载', 'decryption-failed': '解密失败', unsupported: '暂不支持', 'original-unavailable': '原图不可用', 'not-requested': '未请求媒体' }
const api = () => window.electronAPI.archive
function unwrap<T>(reply: { success: boolean; data?: T; error?: string }): T {
  if (!reply.success) throw Error(reply.error || '归档操作失败')
  return reply.data as T
}
export default function ArchivePage({ accountId }: { accountId: string }) {
  const task = useLiveTask('archive')
  const [wizard, setWizard] = useState(false)
  const [filter, setFilter] = useState('')
  const [label, setLabel] = useState('')
  const [names, setNames] = useState<Record<string,string>>(() => {
    try { return JSON.parse(localStorage.getItem('archive.labels') || '{}') || {} } catch { return {} }
  })
  const rename = (id: string, name: string) => {
    const next = { ...names, [id]: name.trim() }
    setNames(next)
    localStorage.setItem('archive.labels', JSON.stringify(next))
  }
  const [estimate, setEstimate] = useState<{ total?: number; free?: number; warnings: string[] }>()
  const [entries, setEntries] = useState<ArchiveEntry[]>([])
  const [jobs, setJobs] = useState<ArchiveJob[]>([])
  const [schedules, setSchedules] = useState<ArchiveSchedule[]>([])
  const [sessions, setSessions] = useState<Array<{ username: string; displayName?: string }>>([])
  const [sessionSearch, setSessionSearch] = useState('')
  const [sessionError, setSessionError] = useState('')
  const [attempt, retry] = useState(0)
  const [sessionsLoading, setSessionsLoading] = useState(true)
  const [selected, setSelected] = useState<string[]>([])
  const [destination, setDestination] = useState('')
  const [includeMedia, setIncludeMedia] = useState(false)
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [mediaPolicy, setMediaPolicy] = useState<ArchiveRequest['mediaPolicy']>('best-available')
  const archiveReaderRef = useRef<HTMLElement>(null)
  const [opened, setOpened] = useState<{ entry: ArchiveEntry; manifest: ArchiveManifest; annotations: ArchiveAnnotations } | null>(null)
  const openedArchiveId = opened?.entry.archiveId
  useEffect(() => {
    if (openedArchiveId) archiveReaderRef.current?.focus()
  }, [openedArchiveId])
  const [targetIdentity, setTargetIdentity] = useState('')
  const [sessionId, setSessionId] = useState('')
  const [messages, setMessages] = useState<ArchiveMessage[]>([])
  const [offset, setOffset] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const setNotice = (text: string) => pushToast('ok', text)
  const [busy, setBusy] = useState(false)
  const [media, setMedia] = useState<Record<string, string>>({})
  const [everyMinutes, setEveryMinutes] = useState(1440)
  const [keep, setKeep] = useState(7)
  const reload = useCallback(async () => {
    const status = unwrap(await api().status())
    setEntries(status.entries); setJobs(status.jobs); setSchedules(status.schedules)
  }, [])
  useEffect(() => { void reload().catch(error => setError(String(error))) }, [reload, task.status])
  useEffect(() => {
    let disposed = false
    setOpened(null); setLabel(''); setDestination('')
    setSelected([])
    setSessions([])
    setSessionError('')
    setSessionsLoading(Boolean(accountId))
    if (accountId) {
      void window.electronAPI.chat.getSessions().then(result => {
        if (!result.success || !result.sessions) throw Error(result.error || '读取会话失败')
        if (!disposed) setSessions(result.sessions)
      }).catch(err => {
        if (!disposed) setSessionError(err instanceof Error ? err.message : String(err))
      }).finally(() => {
        if (!disposed) setSessionsLoading(false)
      })
    }
    return () => { disposed = true }
  }, [accountId, attempt])
  useEffect(() => {
    if (!opened || !sessionId) return
    let disposed = false
    setMessages([]); setOffset(0); setMedia({}); setHasMore(false)
    const read = targetIdentity ? api().evidence(opened.entry.archiveId, sessionId, targetIdentity).then(reply => {
      const evidence = unwrap(reply)
      return { success: true, data: { messages: [evidence.message], nextOffset: 0, hasMore: false, total: 1 } }
    }) : api().page(opened.entry.archiveId, sessionId, 0, 80, query)
    void read.then(reply => {
      if (disposed) return
      const page = unwrap(reply); setMessages(page.messages); setOffset(page.nextOffset); setHasMore(page.hasMore)
    }).catch(error => { if (!disposed) setError(String(error)) })
    return () => { disposed = true }
  }, [opened, sessionId, query, targetIdentity])
  const action = async (run: () => Promise<void>) => {
    setBusy(true); setError(''); setNotice('')
    try { await run(); await reload() } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }
  useEffect(() => { setEstimate(undefined) }, [selected, includeMedia, mediaPolicy, destination, accountId, startDate, endDate])
  const matching = entries.filter(entry => [names[entry.archiveId], entry.path, formatDateTime(new Date(entry.createdAt).getTime())].join(' ').toLowerCase().includes(filter.trim().toLowerCase()))
  const size = (bytes: number) => (bytes / 1048576).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' MB'
  const request = (): ArchiveRequest => {
    const dateRange = exportDateRange(startDate, endDate)
    return { accountId, destination, sessionIds: selected, includeMedia, mediaPolicy, ...(dateRange ? { dateRange } : {}) }
  }
  const openArchive = async (id: string) => {
    const data = unwrap(await api().open(id)); setOpened(data); setQuery(''); setWizard(false); setTargetIdentity(''); setSessionId(data.manifest.sessions[0]?.id || '')
  }
  const sessionKeyword = useDeferredValue(sessionSearch.trim().toLowerCase())
  const visibleSessions = useMemo(() => sessions.filter(session => (sessionKeyword || !isOfficialSession(session.username)) && (
    !sessionKeyword || session.username.toLowerCase().includes(sessionKeyword)
      || session.displayName?.toLowerCase().includes(sessionKeyword))), [sessions, sessionKeyword])
  const selectedSessions = useMemo(() => new Set(selected), [selected])
  const creating = busy || task.status === 'running'

  return <div className="archive-page v13-controls">

    {error ? <p role="alert" className="archive-error">{error}</p> : null}
    {task.status === 'running' ? <section className="panel"><p role="status">{task.message} · {Math.round(task.progress)}%</p><progress max={100} value={task.progress} /><button className="secondary-btn" onClick={() => void action(async () => { unwrap(await api().cancel()) })}>取消归档</button></section> : null}
    {!wizard && <section className="panel archive-library">
      <div className="archive-section-heading"><h2><Archive size={15} />已保存归档 · {entries.length}</h2>
        <div className="archive-inline-actions">
          <button className="secondary-btn" disabled={busy} onClick={() => void action(async () => { const folder = unwrap(await api().chooseDirectory()); if (folder) { const imported = unwrap(await api().import(folder)); await openArchive(imported.entry.archiveId) } })}><FolderOpen size={14} />打开已有归档目录</button>
          <button className="primary-btn" disabled={creating} onClick={() => { setWizard(true); setOpened(null) }}><Plus size={14} />新建归档</button>
        </div>
      </div>
      <p className="ui-help">归档会把聊天完整保存到所选文件夹，不连接微信也能阅读。如果只是把聊天发给别人，请使用“导出数据”。</p>
      {entries.length > 5 && <input type="search" className="ui-input" placeholder="搜索名称、路径或日期" value={filter} onChange={e => setFilter(e.target.value)} />}
      {!!entries.length && !matching.length && <p>没有匹配的归档</p>}
      {!entries.length && <p className="archive-empty">还没有保存的归档。</p>}
      {matching.map(entry => <article key={entry.archiveId} className="archive-entry">
        <div className="archive-entry-info">
          <strong title={entry.path} translate="no">{names[entry.archiveId] || entry.path.split(/[\\/]/).pop()}</strong>
          <span>{[
            formatDateTime(new Date(entry.createdAt).getTime()),
            `${entry.sessions} 个会话`,
            `${entry.messages} 条消息`,
            ...(entry.inventory ? [size(entry.inventory.files.reduce((n, f) => n + f.bytes, 0))] : []),
          ].join(' · ')}</span>
          {entry.retentionReason ? <p>{entry.retentionState === 'cleaning' ? '清理待续跑：' : '受保护：'}{entry.retentionReason}</p> : null}
        </div>
        <div className="archive-inline-actions"><button className="secondary-btn" disabled={busy || entry.retentionState === 'cleaning'} onClick={() => void action(() => openArchive(entry.archiveId))}>离线打开</button><button className="ghost-btn" disabled={busy || entry.retentionState === 'cleaning'} onClick={() => void action(async () => { const folder = unwrap(await api().chooseDirectory()); if (folder) { const result = unwrap(await api().restore(entry.archiveId, folder)); setNotice('已复制并验证：' + result.path) } })}>复制并验证</button></div>
      </article>)}
      {schedules.map(schedule => <div key={schedule.id} className="archive-entry archive-schedule">
        <div className="archive-entry-info"><strong>定期归档</strong><span>{`每 ${schedule.everyMinutes} 分钟 · 保留最新 ${schedule.keep} 份`}</span>
          <p>{schedule.lastError || `下次运行 ${formatDateTime(new Date(schedule.nextRunAt).getTime())}`}</p></div>
        <button className="ghost-btn" disabled={busy} onClick={() => void action(async () => { unwrap(await api().removeSchedule(schedule.id)) })}>移除计划</button>
      </div>)}
      {jobs.filter(job => ['failed', 'aborted', 'interrupted'].includes(job.state)).map(job => <p key={job.id}>{job.error || job.stage} <button className="secondary-btn" disabled={busy || task.status === 'running'} onClick={() => void action(async () => { unwrap(await api().create(job.request, job.id)) })}>校验后续跑</button></p>)}
    </section>}
    {opened ? <section ref={archiveReaderRef} tabIndex={-1} className="panel archive-reader" aria-label="离线阅读"><div className="archive-section-heading"><h2>离线阅读 · 校验通过</h2>
      <input key={opened.entry.archiveId} className="ui-input" maxLength={60} aria-label="本机归档名称" defaultValue={names[opened.entry.archiveId] || ''} placeholder="本机显示名称（离开时保存）" onBlur={e => rename(opened.entry.archiveId, e.target.value)} />
      <button className="secondary-btn" onClick={() => setOpened(null)}>关闭阅读</button></div><p translate="no">{opened.entry.path}</p><p>媒体状态：{Object.entries(opened.manifest.mediaOutcomes).map(([key, count]) => `${mediaStatusLabel[key] || key} ${count}`).join(' · ') || '未请求媒体'}</p>
      <details><summary>归档书签 · {opened.annotations.bookmarks.length}</summary>
        {opened.annotations.bookmarks.map((bookmark, index) => <p key={`${bookmark.sessionId}:${bookmark.sourceIdentityHash || index}`}>
          <span translate="no">{opened.manifest.sessions.find(session => session.id === bookmark.sessionId)?.name || bookmark.sessionId}</span> · {bookmark.note ? <span translate="no">{bookmark.note}</span> : '已保存的消息'}
          {bookmark.resolved && bookmark.sourceIdentityHash ? <button className="secondary-btn" onClick={() => { setSessionId(bookmark.sessionId); setTargetIdentity(bookmark.sourceIdentityHash!); setQuery('') }}>打开书签消息</button> : <span> · 来源未能唯一匹配，原标注已保留</span>}
        </p>)}
      </details>
      <div className="archive-reader-filters"><label>归档会话<select value={sessionId} onChange={event => { setSessionId(event.target.value); setTargetIdentity('') }}>{opened.manifest.sessions.map(session => <option key={session.id} value={session.id} translate="no">{session.name} · {session.count}</option>)}</select></label>
      <label>在归档中筛选<input value={query} onChange={event => { setQuery(event.target.value); setTargetIdentity('') }} /></label></div>
      {targetIdentity ? <button className="secondary-btn" onClick={() => setTargetIdentity('')}>返回完整会话</button> : null}
      {messages.map(message => <article key={message.sourceIdentityHash} className="archive-message"><small>{formatDateTime(message.createTime * 1000)} · <span translate="no">{message.senderDisplayName || message.senderUsername || ''}</span></small><p translate="no">{message.content}</p><small>{mediaStatusLabel[message.mediaOutcome?.status || ''] || ''}</small>
        <details className="archive-evidence"><summary>原始内容与精确来源</summary>
          <p>数据库：{message.sourceIdentity?.db} · 表：{message.sourceIdentity?.table} · 消息 ID：{message.sourceIdentity?.localId}</p>
          <p>证据 ID：{message.sourceIdentityHash}</p><pre translate="no">{message.rawContent || message.content}</pre>
          <button className="secondary-btn" onClick={() => void action(async () => { const evidence = unwrap(await api().evidence(opened.entry.archiveId, sessionId, message.sourceIdentityHash)); await navigator.clipboard.writeText(evidence.uri); setNotice('已复制精确证据引用') })}>复制证据引用</button>
        </details>
        {message.mediaOutcome?.relativePath ? <button className="secondary-btn" onClick={() => void action(async () => { const result = unwrap(await api().media(opened.entry.archiveId, sessionId, message.sourceIdentityHash)); if (result.available && result.url) setMedia(previous => ({ ...previous, [message.sourceIdentityHash]: result.url! })) })}>读取本地媒体</button> : null}
        {media[message.sourceIdentityHash] ? message.localType === 3 ? <img src={media[message.sourceIdentityHash]} alt="归档图片" loading="lazy" /> : <a href={media[message.sourceIdentityHash]} target="_blank" rel="noreferrer">打开归档附件</a> : null}
        <button className="secondary-btn" onClick={() => void action(async () => { const annotations = unwrap(await api().bookmark(opened.entry.archiveId, sessionId, message.sourceIdentityHash, '')); setOpened(previous => previous ? { ...previous, annotations } : previous); setNotice('已保存归档书签') })}>保存书签</button>
      </article>)}
      {hasMore ? <button className="secondary-btn" disabled={busy} onClick={() => void action(async () => { const page = unwrap(await api().page(opened.entry.archiveId, sessionId, offset, 80, query)); setMessages(previous => [...previous, ...page.messages]); setOffset(page.nextOffset); setHasMore(page.hasMore) })}>读取下一页</button> : null}
    </section> : null}
    {wizard && <section className="panel archive-controls">
      <div className="archive-section-heading"><h2><Plus size={15} />新建归档</h2>
        <button className="ghost-btn" disabled={creating} onClick={() => setWizard(false)}>返回归档列表</button></div>

      <div className="archive-step archive-session-picker" role="group" aria-label="会话">
        <h3><span className="exp-num">1</span>选择会话<span className="archive-step-note">{`已选 ${selected.length} 个`}</span></h3>
        <input className="ui-input" type="search" aria-label="会话" value={sessionSearch} placeholder="搜索会话名或微信号"
          disabled={creating || !accountId} onChange={event => setSessionSearch(event.target.value)} />
        {sessionError && <div className="wp-error" role="alert">{sessionError} <button type="button" className="chip" onClick={() => retry(n => n + 1)}>重试</button></div>}
        {sessionError ? null : visibleSessions.length ? <div className="archive-session-list"><Virtuoso
          style={{ height: '100%' }}
          data={visibleSessions}
          computeItemKey={(_, session) => session.username}
          itemContent={(_, session) => <label className="archive-session-option">
            <input type="checkbox" checked={selectedSessions.has(session.username)} disabled={creating}
              onChange={event => {
                const checked = event.target.checked
                setSelected(current => checked ? [...current, session.username] : current.filter(id => id !== session.username))
              }} />
            <span translate="no">{session.displayName || session.username}</span>
          </label>}
        /></div> : <p className="ui-help" role="status">
          {sessionsLoading ? '正在读取会话…' : accountId ? '没有匹配的会话' : '连接微信后可选择会话创建归档'}
        </p>}
      </div>

      <div className="archive-step">
        <h3><span className="exp-num">2</span>时间与媒体</h3>
        <ExportDateFields start={startDate} end={endDate} onStart={setStartDate} onEnd={setEndDate} disabled={creating} />
        <p className="ui-help">使用本地时间，包含起止时刻。留空表示不限。</p>
        <label className="archive-checkbox"><input type="checkbox" disabled={creating} checked={includeMedia} onChange={event => setIncludeMedia(event.target.checked)} />保存本地媒体</label>
        {includeMedia && <label className="ui-field">图片画质<select className="ui-input" disabled={creating} value={mediaPolicy} onChange={event => setMediaPolicy(event.target.value as ArchiveRequest['mediaPolicy'])}><option value="best-available">本地最佳画质（明确标注缩略图）</option><option value="original-only">仅原图（无法证明为原图时标记缺失）</option></select></label>}
      </div>

      <div className="archive-step">
        <h3><span className="exp-num">3</span>保存位置</h3>
        <div className="archive-inline-actions"><span className="archive-path" title={destination}>{destination ? <span translate="no">{destination}</span> : '尚未选择文件夹'}</span><button type="button" className="secondary-btn" disabled={creating} onClick={() => void action(async () => { const folder = unwrap(await api().chooseDirectory()); if (folder) setDestination(folder) })}>{destination ? '更改文件夹' : '选择文件夹'}</button></div>
        <label className="ui-field">归档名称（可选，仅在本机显示）
          <input className="ui-input" maxLength={60} value={label} disabled={creating} onChange={e => setLabel(e.target.value)} /></label>
      </div>

      {estimate && <div role="status" className="archive-estimate">
        {estimate.total == null ? '消息数未知' : <>全时段约 {estimate.total.toLocaleString()} 条，按每条 1 KB 粗估文本 {size(estimate.total * 1024)}</>}
        {estimate.free != null && <> · 可用空间 {size(estimate.free)}</>}。不含媒体，日期范围会影响实际大小。
        {estimate.warnings.map(w => <p key={w}>{w}</p>)}
      </div>}
      <div className="archive-create-actions">
        {(!selected.length || !destination) && <span className="archive-field-note">{!selected.length ? '请先选择要归档的会话' : '请选择保存位置'}</span>}
        <button className="ghost-btn" disabled={creating || !selected.length || !destination} onClick={() => void action(async () => {
          const check = unwrap(await api().preflight(request()))
          if (!check.ok) throw Error(check.errors.join('；'))
          const { counts } = await window.electronAPI.chat.getSessionMessageCounts(selected, { preferHintCache: true })
          const total = counts && selected.every(id => Number.isFinite(counts[id])) ? selected.reduce((n,id) => n + counts[id],0) : undefined
          setEstimate({ total, free: check.freeBytes, warnings: check.warnings })
        })}>估算大小</button>
        <button className="primary-btn" disabled={creating || !accountId || !selected.length || !destination} onClick={() => void action(async () => {
          const preflight = unwrap(await api().preflight(request()))
          if (!preflight.ok) throw Error(preflight.errors.join('；'))
          if (preflight.warnings.length && JSON.stringify(estimate?.warnings) !== JSON.stringify(preflight.warnings)) {
            setEstimate({ free: preflight.freeBytes, warnings: preflight.warnings })
            return
          }
          const entry = unwrap(await api().create(request())); if (label.trim()) rename(entry.archiveId, label); await openArchive(entry.archiveId)
        })}>{estimate?.warnings.length ? '了解风险，继续创建' : '创建归档'}</button>
      </div>
      <details><summary>按以上设置定期归档</summary><p className="ui-help">仅在 Weport 运行且该账号已连接时执行。超出份数的旧归档，只有在新归档完整包含它的消息、媒体和标注时才会清理；其余会保留并显示原因。</p>
        <div className="archive-schedule-fields">
          <label className="ui-field">间隔（分钟）<input className="ui-input" type="number" min={15} max={43200} value={everyMinutes} onChange={event => setEveryMinutes(Number(event.target.value))} /></label>
          <label className="ui-field">保留最新归档数<input className="ui-input" type="number" min={1} max={100} value={keep} onChange={event => setKeep(Number(event.target.value))} /></label>
          <button className="secondary-btn" disabled={busy || !selected.length || !destination} onClick={() => void action(async () => { unwrap(await api().saveSchedule({ request: request(), enabled: true, everyMinutes, keep })); setNotice('定期归档已启用'); setWizard(false) })}>启用定期归档</button>
        </div>
      </details>
    </section>}
  </div>
}
