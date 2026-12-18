import { pushToast } from '../components/ui/ToastStack'
import WeBotHistory from '../components/weportAi/WeBotHistory'
import { createPortal } from 'react-dom'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Clock, History, PenLine, Pin, Play, Plus, Trash2, X } from 'lucide-react'
import AiMarkdown from '../components/weportAi/AiMarkdown'
import ReferencePicker, { type ReferenceCandidate, type ReferencePickerHandle } from '../components/reference/ReferencePicker'
import { findActiveMention, referenceKindLabel, rewriteMentionQuery, stripMention, type ChatReference } from '../utils/mentionTrigger'
import { loadReferenceCandidates } from '../utils/sessionCandidates'
import {
  CATCH_UP_OPTIONS,
  WEEKDAY_OPTIONS,
  describeNextRun,
  describeRelativeTime,
  describeSchedule,
  formatDuration,
  formatStamp,
  runStatusLabel,
  toTwelveHour,
  toTwentyFourHour,
  type Meridiem,
} from '../utils/weBotFormat'
import '../styles/weBot.scss'

export type WeBotSection = 'tasks' | 'notes'

/** 12 小时制的下拉项（12 在前，与「12 点」的读法一致）。 */
const HOUR12_OPTIONS = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]

interface Props {
  section: WeBotSection
  onSectionChange: (section: WeBotSection) => void
  onOpenInAi: (chatId: string) => void
}

const minimizedNoteIds = new Set<string>()

const emptyDraft = () => ({
  title: '',
  description: '',
  triggerMode: 'schedule' as 'schedule' | 'message',
  triggerPattern: '',
  triggerFlags: 'i',
  triggerCooldown: 60,
  scheduleKind: 'daily' as WeBotSchedule['kind'],
  hour: 8,
  minute: 30,
  weekday: 1,
  day: 1,
  everyMinutes: 60,
  catchUp: 'once' as WeBotCatchUp,
  allowParallel: false,
  references: [] as WeBotReference[],
  digestTemplate: 'decisions-deadlines' as 'custom' | 'decisions-deadlines' | 'unanswered-questions' | 'weekly-highlights',
  maxMessages: 200,
  maxInputChars: 24000,
  maxTotalTokens: 8000,
  timeoutSeconds: 120,
})

type Draft = ReturnType<typeof emptyDraft>

/**
 * WeBot：定时任务与笔记板。
 *
 * 一个页面承载两块内容（任务 / 笔记）而不是两个顶级入口：它们是同一个功能
 * 的两面 —— 任务产出笔记，笔记链接回任务。分成两个平级入口只会让用户在
 * 两个页面之间来回跳。
 */
export default function WeBotModule({ section, onSectionChange, onOpenInAi }: Props) {
  const api = window.electronAPI
  const [tasks, setTasks] = useState<WeBotTask[]>([])
  const [filter, setFilter] = useState<'all' | 'enabled' | 'paused' | 'failed'>('all')
  const [query, setQuery] = useState('')
  const [noteTask, setNoteTask] = useState('')
  const [noteDate, setNoteDate] = useState('')
  const [saving, setSaving] = useState(false)
  const [notes, setNotes] = useState<WeBotNote[]>([])
  const [minimized, setMinimized] = useState(() => new Set(minimizedNoteIds))
  const [deleteTarget, setDeleteTarget] = useState<WeBotNote | 'all' | null>(null)
  const [deletingNote, setDeletingNote] = useState(false)
  const toggleNote = (id: string) => {
    if (minimizedNoteIds.has(id)) minimizedNoteIds.delete(id)
    else minimizedNoteIds.add(id)
    setMinimized(new Set(minimizedNoteIds))
  }
  useEffect(() => {
    if (!deleteTarget) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !deletingNote) setDeleteTarget(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [deleteTarget, deletingNote])
  const [runs, setRuns] = useState<WeBotRun[]>([])
  const [candidates, setCandidates] = useState<ReferenceCandidate[]>([])
  const [candidatesState, setCandidatesState] = useState<{ loading: boolean; ok: boolean; error?: string }>({
    loading: true,
    ok: true,
  })
  const [loading, setLoading] = useState(true)
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft>(emptyDraft)
  const setMessage = (message: string) => {
    if (message) pushToast('err', message, undefined, 8000, { key: 'webot' })
  }
  // 编辑器默认收起：任务列表才是这一页的内容，表单只在要建/改任务时出现。
  const [editorOpen, setEditorOpen] = useState(false)

  // `@` 引用状态：pick 的锚点（start/query）与光标位置。
  const [mention, setMention] = useState<{ start: number; query: string; caret: number } | null>(null)
  const pickerRef = useRef<ReferencePickerHandle>(null)
  const descriptionRef = useRef<HTMLTextAreaElement | null>(null)
  const titleRef = useRef<HTMLInputElement | null>(null)

  /** 编辑器里的时间按 12 小时制显示（内部 hour 仍是 0–23）。 */
  const twelveHour = useMemo(() => toTwelveHour(draft.hour), [draft.hour])

  /** 展开了运行记录的任务 id。 */
  const [selectedRunId, setSelectedRunId] = useState<string>()
  const selectedRun = runs.find(run => run.id === selectedRunId)
  const [openLogs, setOpenLogs] = useState<Set<string>>(() => new Set())

  const refresh = useCallback(async () => {
    try {
      const [nextTasks, nextNotes, nextRuns] = await Promise.all([
        api.weBot.listTasks(),
        // 笔记板只放**成功运行**的结论（失败的在运行记录里）。服务端已经过滤，
        // 渲染层不再自己筛 —— 两处各筛一次迟早会分叉。
        api.weBot.listNotes({ limit: 500 }),
        api.weBot.listRuns(),
      ])
      setTasks(nextTasks)
      setNotes(nextNotes)
      setRuns(nextRuns)
    } catch (error) {
      setMessage(`读取 WeBot 数据失败：${String((error as Error)?.message || error)}`)
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void api.weBot.listTasks().then(setTasks).catch(() => undefined), 15000)
    return () => clearInterval(timer)
  }, [refresh, api])

  useEffect(() => {
    // 会话列表只取一次（共享缓存 60s，两个 `@` 入口共用）：引用候选不需要实时刷新，
    // 而每次打开页面都去读 WCDB 会明显拖慢页面切换。
    // 解包与映射统一走 utils/sessionCandidates —— 以前这里按 `data` 解包
    // `chat:getSessions` 的 `{ sessions }` 返回，于是永远显示「先连接微信」。
    let cancelled = false
    void (async () => {
      const result = await loadReferenceCandidates(() => api.chat.getSessions())
      if (cancelled) return
      setCandidatesState({ loading: false, ok: result.ok, error: result.error })
      setCandidates(result.candidates)
    })()
    return () => {
      cancelled = true
    }
  }, [api])

  const unsubscribe = useCallback(
    () => {
      const offNote = api.weBot.onNote(() => void refresh())
      // 任务开始的那一刻就把「运行中」写进记录并展开这一段的日志：
      // 定时任务可能跑几分钟，用户在这一页上要能看见它正在跑，而不是等最后
      // 弹一个弹窗。失败时的错误文本也随之落在同一处。
      const offRun = api.weBot.onRunStarted((run) => {
        setRuns((prev) => [run, ...prev.filter((item) => item.id !== run.id)])
        setOpenLogs((prev) => new Set(prev).add(run.taskId))
      })
      /**
       * 结束回调（成功与失败都有，v1.0.1）。
       *
       * 以前这条链路是「来了新笔记 → 整页重读」：失败也会写一条笔记，所以歪打正着
       * 能用。失败不再落笔记之后，一条失败的运行会永远停在「运行中」—— 这里用
       * 服务端回的终态记录原地替换那一行，顺手把日志留着展开（失败信息就在里面）。
       */
      const offFinished = api.weBot.onRunFinished((run) => {
        setRuns((prev) => prev.map((item) => (item.id === run.id ? run : item)))
        setOpenLogs((prev) => new Set(prev).add(run.taskId))
      })
      return () => {
        offNote()
        offRun()
        offFinished()
      }
    },
    [api, refresh]
  )
  useEffect(() => unsubscribe(), [unsubscribe])

  const toggleLog = (taskId: string) => {
    setOpenLogs((prev) => {
      const next = new Set(prev)
      if (next.has(taskId)) next.delete(taskId)
      else next.add(taskId)
      return next
    })
  }

  // 一个任务都没有时自动展开编辑器：新用户第一次进来不该只看到一个空列表，
  // 直接把「怎么建第一个任务」摆在他面前。只自动展开一次，之后尊重用户的手动收起。
  const autoOpened = useRef(false)
  useEffect(() => {
    if (loading || autoOpened.current) return
    autoOpened.current = true
    if (tasks.length === 0) setEditorOpen(true)
  }, [loading, tasks.length])

  const runsByTask = useMemo(() => {
    const map = new Map<string, WeBotRun[]>()
    // runs 是**全量、倒序**（最新在前）的历史。旧实现每个任务只留第一条，
    // 于是「上次失败：fetch failed」后面没有任何上下文 —— 用户看不到这次
    // 是什么时候跑的、跑了多久、之前有没有成功过。这里按任务分组保留全部。
    for (const run of runs) {
      const list = map.get(run.taskId)
      if (list) list.push(run)
      else map.set(run.taskId, [run])
    }
    return map
  }, [runs])

  const visibleNotes = useMemo(() => notes.filter(note => {
    const date = new Date(note.createdAt)
    const day = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
    return (!noteTask || note.taskId === noteTask) && (!noteDate || day === noteDate) &&
      [note.title, note.taskTitle, note.summary].join(' ').toLowerCase().includes(query.trim().toLowerCase())
  }).sort((a,b) => Number(b.pinned) - Number(a.pinned) || b.createdAt - a.createdAt), [notes, query, noteTask, noteDate])
  const visibleTasks = tasks.filter(task => filter === 'all' ||
    (filter === 'failed' ? runsByTask.get(task.id)?.[0]?.status === 'error' : task.enabled === (filter === 'enabled')))
  const outcome = (run: WeBotRun) => {
    if (run.error) return /ENOTFOUND|fetch failed|ECONN/i.test(run.error) ? '无法连接模型服务，请检查网络与服务地址' : run.error
    if (run.outcome === 'no-change') return '没有新的相关消息'
    if (run.outcome === 'duplicate') return '本次内容已处理'
    const note = notes.find(item => item.runId === run.id)
    return note ? note.title : run.status === 'running' ? '正在处理…' : run.noteId ? '已生成笔记' : '无笔记'
  }
  const startCreate = () => {
    setEditingId(null)
    setDraft(emptyDraft())
  }

  const startEdit = (task: WeBotTask) => {
    setEditingId(task.id)
    setDraft({
      ...emptyDraft(),
      title: task.title,
      description: task.description,
      catchUp: task.catchUp,
      allowParallel: task.allowParallel,
      references: task.references.map((reference) => ({ ...reference })),
      digestTemplate: task.digest?.template || 'custom',
      maxMessages: task.digest?.limits.maxMessages || 200,
      maxInputChars: task.digest?.limits.maxInputChars || 24000,
      maxTotalTokens: task.digest?.limits.maxTotalTokens || 8000,
      timeoutSeconds: (task.digest?.limits.timeoutMs || 120000) / 1000,
      triggerMode: task.trigger ? 'message' : 'schedule',
      triggerPattern: task.trigger?.pattern || '',
      triggerFlags: task.trigger?.flags || 'i',
      triggerCooldown: task.trigger?.cooldownSeconds || 60,
      ...(task.schedule.kind === 'daily'
        ? { scheduleKind: 'daily', hour: task.schedule.hour, minute: task.schedule.minute }
        : task.schedule.kind === 'weekly'
          ? { scheduleKind: 'weekly', hour: task.schedule.hour, minute: task.schedule.minute, weekday: task.schedule.weekday }
          : task.schedule.kind === 'monthly'
            ? { scheduleKind: 'monthly', hour: task.schedule.hour, minute: task.schedule.minute, day: task.schedule.day }
            : { scheduleKind: 'interval', everyMinutes: task.schedule.everyMinutes }),
    })
  }

  const openCreate = () => {
    startCreate()
    setEditorOpen(true)
    // 打开后把光标送进标题：这一步几乎总是用户点「新建任务」后想做的事。
    requestAnimationFrame(() => titleRef.current?.focus())
  }

  const openEdit = (task: WeBotTask) => {
    startEdit(task)
    setEditorOpen(true)
  }

  const closeEditor = () => {
    setEditorOpen(false)
    startCreate()
  }

  const buildSchedule = (value: Draft): WeBotSchedule => {
    if (value.scheduleKind === 'daily') return { kind: 'daily', hour: value.hour, minute: value.minute }
    if (value.scheduleKind === 'weekly') return { kind: 'weekly', weekday: value.weekday, hour: value.hour, minute: value.minute }
    if (value.scheduleKind === 'monthly') return { kind: 'monthly', day: value.day, hour: value.hour, minute: value.minute }
    // 间隔任务的锚点取「创建/保存的当下」，之后按固定周期推进。
    return { kind: 'interval', everyMinutes: value.everyMinutes, anchorMs: 0 }
  }

  const save = async (test = false) => {
    if (saving) return
    if (!draft.title.trim()) {
      setMessage('请先填写任务标题')
      return
    }
    const schedule = buildSchedule(draft)
    const trigger = draft.triggerMode === 'message' ? { kind: 'message' as const, pattern: draft.triggerPattern, flags: draft.triggerFlags, cooldownSeconds: draft.triggerCooldown, accountId: '' } : undefined
    const existing = tasks.find(task => task.id === editingId)
    const digest = draft.digestTemplate === 'custom' ? undefined : {
      template: draft.digestTemplate,
      scope: existing?.digest?.scope || { accountId: '', sessionIds: draft.references.map(ref => ref.id), startTime: Math.floor(Date.now() / 1000) - 7 * 86400 },
      limits: { maxMessages: draft.maxMessages, maxInputChars: draft.maxInputChars, maxTotalTokens: draft.maxTotalTokens, timeoutMs: draft.timeoutSeconds * 1000 },
    }
    if (digest && !draft.references.length) { setMessage('请先用 @ 选择摘要会话；范围在创建后固定。'); return }
    setSaving(true)
    try {
      if (editingId) {
        const updated = await api.weBot.updateTask(editingId, {
          title: draft.title.trim(),
          description: draft.description.trim(),
          schedule,
          trigger,
          catchUp: draft.catchUp,
          allowParallel: draft.allowParallel,
          references: draft.references,
          ...(digest ? { digest } : {}),
        })
        if (!updated) throw Error('任务不存在，请刷新列表')
      } else {
        const created = await api.weBot.createTask({
          enabled: !test,
          title: draft.title.trim(),
          description: draft.description.trim(),
          schedule,
          trigger,
          catchUp: draft.catchUp,
          allowParallel: draft.allowParallel,
          references: draft.references,
          ...(digest ? { digest } : {}),
        })
        if (test) {
          closeEditor()
          setFilter('all')
          await refresh()
          await runTask(created)
          return
        }
      }
      setFilter('all')
      closeEditor()
      await refresh()
    } catch (error) {
      setMessage(`保存失败：${String((error as Error)?.message || error)}`)
    } finally { setSaving(false) }
  }

  const removeTask = async (task: WeBotTask) => {
    try {
      if (!await api.weBot.deleteTask(task.id)) throw Error('任务已不存在')
      if (editingId === task.id) closeEditor()
      await refresh()
    } catch (error) { setMessage('删除任务失败：' + String(error)) }
  }

  const runTask = async (task: WeBotTask) => {
    setBusyTaskId(task.id)
    setMessage('')
    try {
      const result = await api.weBot.runNow(task.id)
      if (!result.success) setMessage(`运行失败：${result.error || '未知错误'}`)
      await refresh()
    } catch (error) {
      setMessage('运行失败：' + String(error))
    } finally {
      setBusyTaskId(null)
    }
  }

  const toggleEnabled = async (task: WeBotTask) => {
    try {
      if (!await api.weBot.updateTask(task.id, { enabled: !task.enabled })) throw Error('任务已不存在')
      await refresh()
    } catch (error) { setMessage('修改任务失败：' + String(error)) }
  }

  // -------------------------------------------------------------------------
  // `@` 引用：与 WeportAI 输入框共用同一套纯逻辑（utils/mentionTrigger.ts）
  // -------------------------------------------------------------------------

  const syncMention = (value: string, caret: number) => {
    const active = findActiveMention(value, caret)
    setMention(active ? { ...active, caret } : null)
  }

  const pickReference = (reference: ChatReference) => {
    if (!mention) return
    const textarea = descriptionRef.current
    const current = draft.description
    // 光标只有在**焦点确实还在输入框里**时才可信：用户在弹层搜索框里打过字的话，
    // textarea.selectionStart 是上一次的旧值，用它去切文本会切错位置。
    const caret = document.activeElement === textarea ? (textarea?.selectionStart ?? mention.caret) : mention.caret
    // **只加 chip，不往输入框里写 `@名称`**：文本与引用列表各只有一个来源，
    // 同一份引用不会再出现两次（用户报的"名字同时出现在输入框和下面"）。
    const { value, caret: nextCaret } = stripMention(current, { start: mention.start, query: mention.query }, caret)
    setDraft((prev) => ({
      ...prev,
      description: value,
      // 同一个会话只引用一次；重复 `@` 同一群没有意义，还会让提示里出现两份。
      references: prev.references.some((item) => item.id === reference.id)
        ? prev.references
        : [...prev.references, { id: reference.id, label: reference.label, kind: reference.kind }],
    }))
    setMention(null)
    requestAnimationFrame(() => {
      textarea?.focus()
      textarea?.setSelectionRange(nextCaret, nextCaret)
    })
  }

  /**
   * 弹层搜索框里改了查询串 → 改写输入框里的那段 `@查询`。
   *
   * 查询串的唯一来源是输入框的文本，弹层只是它的另一个视图；两边各存一份
   * 状态最后一定会跑偏（输入框里是 `@化`、列表筛的是 `化学`）。
   */
  const setMentionQuery = (query: string) => {
    if (!mention) return
    const textarea = descriptionRef.current
    const caret = document.activeElement === textarea ? (textarea?.selectionStart ?? mention.caret) : mention.caret
    const { value, caret: nextCaret } = rewriteMentionQuery(
      draft.description,
      { start: mention.start, query: mention.query },
      caret,
      query
    )
    setDraft((prev) => ({ ...prev, description: value }))
    setMention({ start: mention.start, query: value.slice(mention.start + 1, nextCaret), caret: nextCaret })
    // 焦点在弹层搜索框里时**不要**把它抢回 textarea —— 用户正在那里打字。
    if (document.activeElement?.closest?.('.ref-picker')) return
    requestAnimationFrame(() => {
      textarea?.focus()
      textarea?.setSelectionRange(nextCaret, nextCaret)
    })
  }

  const removeReference = (id: string) => {
    setDraft((prev) => ({ ...prev, references: prev.references.filter((item) => item.id !== id) }))
  }

  if (loading) return <div className="webot-loading">正在加载 WeBot…</div>

  return (
    <div className="webot">
      <div className="webot-toolbar">
        <div className="ui-segmented" role="group" aria-label="WeBot 视图">
          <button type="button" aria-pressed={section === 'tasks'} onClick={() => onSectionChange('tasks')}>任务 · {tasks.length}</button>
          <button type="button" data-webot-notes aria-pressed={section === 'notes'} onClick={() => onSectionChange('notes')}>笔记 · {notes.length}</button>
        </div>
        {section === 'tasks' && <select className="ui-input webot-filter" aria-label="任务状态" value={filter} onChange={e => setFilter(e.target.value as typeof filter)}>
          <option value="all">全部任务</option><option value="enabled">已启用</option><option value="paused">已暂停</option><option value="failed">上次失败</option>
        </select>}
        <div className="webot-toolbar-actions">
          {section === 'tasks' ? (
            <button type="button" className="primary-btn" onClick={openCreate}>
              <Plus size={14} /> 新建任务
            </button>
          ) : (
            <>
              {/* 「只看未读」整块删除（v1.0.1）：未读/已读在 WeBot 里没有意义 ——
                  笔记是任务的结论，不是待办收件箱。删除与收起是独立操作。 */}
              {notes.length > 0 ? (
                <button
                  type="button"
                  className="ghost-btn webot-danger"
                  onClick={() => setDeleteTarget('all')}
                >
                  <Trash2 size={13} /> 清空
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>

      {selectedRun ? <WeBotHistory key={selectedRun.id} run={selectedRun} onClose={() => setSelectedRunId(undefined)} onOpenInAi={onOpenInAi} /> : null}
      {section === 'tasks' ? (
        <div className="webot-body">
          {editorOpen ? (
            <section className="webot-editor" aria-label={editingId ? '编辑任务' : '新建任务'}>
              <header className="webot-editor-head">
                <h3>{editingId ? '编辑任务' : '新建任务'}</h3>
                <button type="button" className="ghost-btn" onClick={closeEditor}>
                  <X size={14} /> 关闭
                </button>
              </header>

              <div className="webot-editor-grid">
                <div className="webot-editor-col">
                  <label className="webot-field">
                    <span>摘要模板</span>
                    <select value={draft.digestTemplate} disabled={Boolean(editingId && tasks.find(task => task.id === editingId)?.digest)} onChange={e => setDraft(prev => ({ ...prev, digestTemplate: e.target.value as Draft['digestTemplate'] }))}>
                      <option value="decisions-deadlines">决定与截止日期</option>
                      <option value="unanswered-questions">待答复问题</option>
                      <option value="weekly-highlights">每周要点</option>
                      <option value="custom">常规定时任务</option>
                    </select>
                  </label>
                  <label className="webot-field">
                    <span>标题</span>
                    <input
                      ref={titleRef}
                      value={draft.title}
                      maxLength={80}
                      placeholder="例如：化学群作业整理"
                      onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
                    />
                  </label>

                  <div className="webot-field">
                    <span>任务内容</span>
                    <textarea
                  ref={descriptionRef}
                  rows={5}
                  value={draft.description}
                  placeholder="描述要做什么。输入 @ 可以引用一个群或联系人，例如：@化学 3 班 每天找出布置的作业并整理成笔记。"
                  onChange={(e) => {
                    setDraft((prev) => ({ ...prev, description: e.target.value }))
                    syncMention(e.target.value, e.target.selectionStart ?? e.target.value.length)
                  }}
                  onKeyDown={(e) => {
                    if (!mention) return
                    // 选择器把按键交给它处理；只有它消费了按键我们才阻止默认行为，
                    // 否则用户没法在描述里正常打字。
                    const consumed = pickerRef.current?.handleKeyDown(e as unknown as { key: string; preventDefault: () => void })
                    if (consumed) e.preventDefault()
                    if (!consumed && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End')) {
                      setMention(null)
                    }
                  }}
                  onBlur={(e) => {
                    // 焦点落进选择器（它渲染在 body 下的浮层里，`relatedTarget`
                    // 仍然指向那个真实的 input）时**不要**关掉它 —— 用户点搜索框
                    // 是想在里面打字，旧版那 120ms 的延迟关闭正好把选择器收走，
                    // 于是"搜索框点了就没了"。
                    if ((e.relatedTarget as HTMLElement | null)?.closest?.('.ref-picker')) return
                    // 延迟关闭：点击选择器条目时会先触发 blur。
                    setTimeout(() => setMention(null), 120)
                  }}
                />
                {mention ? (
                  <ReferencePicker
                    ref={pickerRef}
                    anchor={descriptionRef}
                    query={mention.query}
                    candidates={candidates}
                    loading={candidatesState.loading}
                    ok={candidatesState.ok}
                    error={candidatesState.error}
                    onQueryChange={setMentionQuery}
                    onPick={pickReference}
                    onClose={() => setMention(null)}
                    pickedIds={draft.references.map((item) => item.id)}
                    onReturnFocus={() => descriptionRef.current?.focus()}
                  />
                ) : null}
              </div>

              {draft.references.length > 0 ? (
                <div className="ref-chips">
                  {draft.references.map((reference) => (
                    <span className="ref-chip" key={reference.id}>
                      @{reference.label}
                      <button type="button" onClick={() => removeReference(reference.id)} aria-label={`移除引用 ${reference.label}`}>
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}

                </div>

                <div className="webot-editor-col">
                  <div className="webot-field">
                    <label htmlFor="webot-trigger-mode">触发方式</label>
                    <select id="webot-trigger-mode" value={draft.triggerMode} onChange={event => setDraft(previous => ({ ...previous, triggerMode: event.target.value as 'schedule' | 'message' }))}>
                      <option value="schedule">按时间执行</option><option value="message">新消息匹配正则</option>
                    </select>
                  </div>
                  {draft.triggerMode === 'message' ? <div className="webot-field">
                    <label htmlFor="webot-trigger-pattern">正则表达式</label>
                    <input id="webot-trigger-pattern" value={draft.triggerPattern} maxLength={512} placeholder="例如：截止|提交|deadline" onChange={event => setDraft(previous => ({ ...previous, triggerPattern: event.target.value }))} />
                    <label htmlFor="webot-trigger-flags">正则标志</label><input id="webot-trigger-flags" value={draft.triggerFlags} onChange={event => setDraft(previous => ({ ...previous, triggerFlags: event.target.value }))} />
                    <span className="hint">可选标志：i 忽略大小写，m 多行匹配，s 让点号匹配换行，u 使用 Unicode 模式。</span>
                    <label htmlFor="webot-trigger-cooldown">冷却时间（秒）</label><input id="webot-trigger-cooldown" type="number" min={1} max={86400} value={draft.triggerCooldown} onChange={event => setDraft(previous => ({ ...previous, triggerCooldown: Number(event.target.value) || 60 }))} />
                    <span className="hint">只匹配开启任务后收到的新消息；可用 @ 指定会话。任务绑定创建时的账号；暂停期间的新消息不会补跑。</span>
                  </div> : null}
                  <div className="webot-field" hidden={draft.triggerMode === 'message'}>
                    <span>执行频率</span>
                <div className="segmented" role="radiogroup" aria-label="执行频率">
                  {(
                    [
                      { id: 'daily', label: '每天' },
                      { id: 'weekly', label: '每周' },
                      { id: 'monthly', label: '每月' },
                      { id: 'interval', label: '间隔' },
                    ] as const
                  ).map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={draft.scheduleKind === option.id}
                      className="segmented-item"
                      data-active={draft.scheduleKind === option.id}
                      onClick={() => setDraft((prev) => ({ ...prev, scheduleKind: option.id }))}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>

                <div className="webot-schedule-row" hidden={draft.triggerMode === 'message'}>
                  {draft.scheduleKind === 'interval' ? (
                    <label>
                      <span>每</span>
                      <input
                        type="number"
                        min={5}
                        max={1440}
                        value={draft.everyMinutes}
                        onChange={(e) => setDraft((prev) => ({ ...prev, everyMinutes: Number(e.target.value) || 60 }))}
                      />
                      <span>分钟</span>
                    </label>
                  ) : (
                    <>
                      {draft.scheduleKind === 'weekly' ? (
                        <select value={draft.weekday} onChange={(e) => setDraft((prev) => ({ ...prev, weekday: Number(e.target.value) }))}>
                          {WEEKDAY_OPTIONS.map((label, index) => (
                            <option key={label} value={index}>
                              {label}
                            </option>
                          ))}
                        </select>
                      ) : null}
                      {draft.scheduleKind === 'monthly' ? (
                        <label>
                          <span>每月</span>
                          <input
                            type="number"
                            min={1}
                            max={31}
                            value={draft.day}
                            onChange={(e) => setDraft((prev) => ({ ...prev, day: Number(e.target.value) || 1 }))}
                          />
                          <span>日</span>
                        </label>
                      ) : null}
                      <label className="webot-clock">
                        {/* 小时用 12 小时制下拉 + 上午/下午（用户报的："执行时间要 AM/PM，
                            小时是 12 不是 24"）。内部分钟点仍是 0–23：调度、已落盘的任务
                            与 `nextRunAfter` 都按 24 小时制工作，只有这一处录入/显示换算。 */}
                        <select
                          aria-label="小时"
                          value={twelveHour.hour}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              hour: toTwentyFourHour(Number(e.target.value), twelveHour.meridiem),
                            }))
                          }
                        >
                          {HOUR12_OPTIONS.map((value) => (
                            <option key={value} value={value}>
                              {value}
                            </option>
                          ))}
                        </select>
                        <span>:</span>
                        <input
                          aria-label="分钟"
                          type="number"
                          min={0}
                          max={59}
                          value={draft.minute}
                          onChange={(e) => setDraft((prev) => ({ ...prev, minute: Number(e.target.value) || 0 }))}
                        />
                        <span className="segmented webot-meridiem" role="radiogroup" aria-label="上午或下午">
                          {(
                            [
                              { id: 'am', label: '上午' },
                              { id: 'pm', label: '下午' },
                            ] as const
                          ).map((option) => (
                            <button
                              key={option.id}
                              type="button"
                              role="radio"
                              aria-checked={twelveHour.meridiem === option.id}
                              className="segmented-item"
                              data-active={twelveHour.meridiem === option.id}
                              onClick={() =>
                                setDraft((prev) => ({ ...prev, hour: toTwentyFourHour(twelveHour.hour, option.id) }))
                              }
                            >
                              {option.label}
                            </button>
                          ))}
                        </span>
                      </label>
                    </>
                  )}
                </div>
                <p className="webot-hint">
                  {draft.triggerMode === 'message' ? `正则消息触发 · 冷却 ${draft.triggerCooldown} 秒` : `${describeSchedule(buildSchedule(draft))} · 下次 ${describeNextRun(Date.now() + 60_000)}`}
                </p>
              </div>

              <div className="webot-field">
                <span>错过时怎么办</span>
                <div className="webot-radio-list">
                  {CATCH_UP_OPTIONS.map((option) => (
                    <label key={option.id} className="webot-radio">
                      <input
                        type="radio"
                        name="webot-catchup"
                        checked={draft.catchUp === option.id}
                        onChange={() => setDraft((prev) => ({ ...prev, catchUp: option.id }))}
                      />
                      <span>
                        <strong>{option.label}</strong>
                        <em>{option.hint}</em>
                      </span>
                    </label>
                  ))}
                </div>
              </div>

              <label className="webot-checkbox">
                <input
                  type="checkbox"
                  checked={draft.allowParallel}
                  onChange={(e) => setDraft((prev) => ({ ...prev, allowParallel: e.target.checked }))}
                />
                <span>允许与其他任务同时运行（默认串行，避免同时抢占数据库）</span>
              </label>
                  {draft.digestTemplate !== 'custom' ? (
                    <details className="webot-budget">
                      <summary>高级设置 · 运行限制</summary>
                      <p className="webot-hint">只读取所选账号与会话的新增消息；首次检查近七天。来源范围创建后固定。</p>
                      <div className="webot-budget-grid">
                        <label className="webot-field"><span>每次最多消息数</span><input type="number" min={1} max={1000} value={draft.maxMessages} onChange={e => setDraft(prev => ({ ...prev, maxMessages: Number(e.target.value) }))} /></label>
                        <label className="webot-field"><span>文本字符上限</span><input type="number" min={1000} max={100000} value={draft.maxInputChars} onChange={e => setDraft(prev => ({ ...prev, maxInputChars: Number(e.target.value) }))} /></label>
                        <label className="webot-field"><span>Token（词元）用量上限</span><input type="number" min={256} max={32000} value={draft.maxTotalTokens} onChange={e => setDraft(prev => ({ ...prev, maxTotalTokens: Number(e.target.value) }))} /></label>
                        <label className="webot-field"><span>超时秒数</span><input type="number" min={1} max={300} value={draft.timeoutSeconds} onChange={e => setDraft(prev => ({ ...prev, timeoutSeconds: Number(e.target.value) }))} /></label>
                      </div>
                      <p className="webot-hint">没有新增时不调用模型、不通知。每次最多一次请求；Token（词元）用量上限不是账单硬上限，结论需复核。</p>
                    </details>
                  ) : null}
                </div>
              </div>

              <p className="webot-hint">{draft.triggerMode === 'schedule' ? describeSchedule(buildSchedule(draft)) : '匹配新消息时运行'} · 需保持 Weport 运行。退出或休眠期间不会执行，恢复后按补跑设置处理。</p>
              <div className="webot-editor-actions">
                <button type="button" className="ghost-btn" onClick={closeEditor}>
                  取消
                </button>
                {!editingId && draft.triggerMode === 'schedule' && <button type="button" className="secondary-btn" disabled={saving} title="保存为暂停状态并真实运行一次，可能产生模型费用" onClick={() => void save(true)}>保存并试运行（暂不启用）</button>}
                <button type="button" className="primary-btn" disabled={saving} onClick={() => void save()}>
                  <Check size={14} />
                  {editingId ? '保存修改' : '创建任务'}
                </button>
              </div>
            </section>
          ) : null}

          <div className="webot-list">
            {tasks.length === 0 ? (
              <div className="webot-empty">
                还没有定时任务。点击右上角「新建任务」创建，例如每天早上 8:30 整理群消息。
              </div>
            ) : null}

            {tasks.length > 0 && !visibleTasks.length && <p className="webot-empty">没有符合条件的任务</p>}
            {visibleTasks.map((task) => {
              const taskRuns = runsByTask.get(task.id) || []
              const lastRun = taskRuns[0]
              const logOpen = openLogs.has(task.id)
              const running = taskRuns.some((run) => run.status === 'running') || busyTaskId === task.id
              return (
                <div className="webot-card" key={task.id} data-active={editingId === task.id} data-enabled={task.enabled}>
                  <div className="webot-card-overview">
                    <header>
                      <h3 className="webot-card-title">{task.title}</h3>
                      <label className="webot-switch" title={task.enabled ? '已启用，点击停用' : '已停用，点击启用'}>
                        <input type="checkbox" checked={task.enabled} aria-label={`${task.enabled ? '停用' : '启用'}任务 ${task.title}`} onChange={() => void toggleEnabled(task)} />
                        <span />
                      </label>
                    </header>

                    <div className="webot-card-meta">
                      <span>
                        <Clock size={12} /> {task.trigger ? `消息正则：/${task.trigger.pattern}/${task.trigger.flags} · 冷却 ${task.trigger.cooldownSeconds} 秒` : describeSchedule(task.schedule)}
                      </span>
                      <span>{!task.enabled ? '已暂停' : task.trigger ? '等待新消息匹配' : `下次 ${describeNextRun(task.nextRunAt)}`}</span>
                    </div>

                    {task.references.length > 0 ? (
                      <div className="ref-chips">
                        {task.references.map((reference) => (
                          <span className="ref-chip" key={reference.id}>
                            @{reference.label}
                            <span className="webot-chip-kind">{referenceKindLabel(reference.kind)}</span>
                          </span>
                        ))}
                      </div>
                    ) : null}

                  </div>
                  <div className="webot-card-actions">
                    <button type="button" className="ghost-btn" disabled={running || !!busyTaskId || (!!task.trigger && !task.enabled)} onClick={() => void runTask(task)} title="立即运行一次">
                      <Play size={13} />
                      {running ? '运行中…' : lastRun?.status === 'error' ? '重试' : '运行'}
                    </button>
                    <button type="button" className="ghost-btn" onClick={() => openEdit(task)}>
                      <PenLine size={13} /> 编辑
                    </button>
                    {/* 运行记录入口一直存在（不只失败时）：想看「昨晚那次到底跑没跑」，
                        不该先制造一次失败。 */}
                    <button
                      type="button"
                      className="ghost-btn webot-card-log"
                      onClick={() => toggleLog(task.id)}
                      aria-expanded={logOpen}
                      data-busy={running || undefined}
                      title="运行历史"
                      aria-label={`${logOpen ? '收起' : '查看'} ${task.title} 的运行记录`}
                    >
                      <History size={13} /> 运行历史
                      {taskRuns.length > 0 ? taskRuns.length : ''}
                      {logOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    </button>
                    <button
                      type="button"
                      className="ghost-btn webot-danger webot-card-delete"
                      onClick={() => void removeTask(task)}
                      title="删除任务（已有笔记会保留）"
                      aria-label={`删除任务 ${task.title}`}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  {task.triggerError ? <div className="webot-card-error" role="alert">消息触发：{task.triggerError}</div> : null}

                  {logOpen || lastRun ? (
                    <div className="webot-runs" data-expanded={logOpen} aria-label={`${task.title} 的运行记录`}>
                      {taskRuns.length === 0 ? (
                        <div className="webot-runs-empty">这个任务还没有运行过。</div>
                      ) : (
                        (logOpen ? taskRuns : taskRuns.slice(0, 1)).map((run) => (
                          <button type="button" className="webot-run" key={run.id} data-status={run.status} onClick={() => setSelectedRunId(run.id)}>
                            <div className="webot-run-head">
                              <span className="webot-run-time">{!logOpen && '上次运行 · '}{formatStamp(run.startedAt)}</span>
                              <span className="webot-run-status" data-status={run.status}>
                                {runStatusLabel(run.status)}
                              </span>
                              <span className="webot-run-outcome">{outcome(run)}</span>
                              <span className="webot-run-detail">查看详情</span>
                              <span className="webot-run-duration">{formatDuration(run.durationMs)}</span>
                            </div>
                          </button>
                        ))
                      )}
                    </div>
                  ) : null}

                </div>
              )
            })}
          </div>
        </div>
      ) : (
        <div className="webot-notes">
          {notes.length === 0 ? (
            <div className="webot-empty">还没有笔记。任务跑完后，结果会以简短卡片的形式出现在这里。</div>
          ) : null}

          <div className="webot-note-filters">
            <input className="ui-input" type="search" aria-label="搜索笔记" placeholder="搜索标题、内容或任务" value={query} onChange={e => setQuery(e.target.value)} />
            <select className="ui-input" aria-label="来源任务" value={noteTask} onChange={e => setNoteTask(e.target.value)}>
              <option value="">全部任务</option>
              {Array.from(new Map(notes.map(n => [n.taskId, n.taskTitle]))).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
            </select>
            <input className="ui-input" aria-label="笔记日期" type="date" value={noteDate} onChange={e => setNoteDate(e.target.value)} />
          </div>
          {notes.length > 0 && !visibleNotes.length && <p className="webot-empty">没有匹配的笔记</p>}
          <div className="webot-note-list">
            {visibleNotes.map((note) => (
              <article className="webot-note" key={note.id}>
                <header>
                  <h4><button type="button" className="ghost-btn" aria-expanded={!minimized.has(note.id)} onClick={() => toggleNote(note.id)}>{minimized.has(note.id) ? <ChevronRight size={13} /> : <ChevronDown size={13} />}{note.title}</button></h4>
                  <span className="webot-note-time">{describeRelativeTime(note.createdAt)}</span>
                </header>
                {/* 笔记正文按 **Markdown** 渲染（v1.0.1）。模型本来就输出 md
                    （`- 第 3 题`、`**周三小测**`），旧版按纯文本渲染，用户看到的
                    是裸露的星号和短横线。 */}
                <div className="webot-note-body" hidden={minimized.has(note.id)}>
                  <AiMarkdown text={note.summary} />
                </div>
                <footer>
                  <span className="webot-note-task" translate="no">{note.taskTitle}</span>
                  {note.references.map((reference) => (
                    <span className="ref-chip" key={reference.id}>
                      @{reference.label}
                    </span>
                  ))}
                  <div className="webot-note-actions">
                    {runs.some(r => r.id === note.runId) && <button type="button" className="ghost-btn" onClick={() => setSelectedRunId(note.runId)}>来源</button>}
                    <button type="button" className="ghost-btn" onClick={() => void navigator.clipboard.writeText(note.summary).then(() => pushToast('ok', '笔记已复制')).catch(() => setMessage('复制笔记失败'))}>复制</button>
                    <button type="button" className="ghost-btn" onClick={() => void api.weBot.exportNote(note.id).then(saved => { if (saved) pushToast('ok', '已导出 Markdown') }).catch(() => setMessage('导出笔记失败'))}>导出</button>
                    <button
                      type="button"
                      className="ghost-btn"
                      aria-pressed={note.pinned}
                      title={note.pinned ? '取消置顶' : '置顶'}
                      onClick={async () => {
                        try {
                          if (!await api.weBot.updateNote(note.id, { pinned: !note.pinned })) throw Error('笔记不存在')
                          await refresh()
                        } catch (error) { setMessage('更新笔记失败：' + String(error)) }
                      }}
                    >
                      <Pin size={13} />
                    </button>
                    <button type="button" className="ghost-btn webot-danger webot-note-delete" title="删除笔记" aria-label={`删除笔记 ${note.title}`} onClick={() => setDeleteTarget(note)}><Trash2 size={13} /></button>
                  </div>
                </footer>
              </article>
            ))}
          </div>
        </div>
      )}
      {deleteTarget && createPortal(
        <div className="modal-backdrop" onClick={() => { if (!deletingNote) setDeleteTarget(null) }}>
          <div className="modal danger" role="dialog" aria-modal="true" aria-labelledby="webot-delete-title" onClick={(event) => event.stopPropagation()}>
            <h3 id="webot-delete-title"><Trash2 size={15} />{deleteTarget === 'all' ? '清空所有笔记？' : '删除这条笔记？'}</h3>
            <p>{deleteTarget === 'all' ? '所有笔记' : deleteTarget.title}将被永久删除，此操作无法恢复。</p>
            <div className="modal-actions">
              <button type="button" className="secondary-btn" autoFocus disabled={deletingNote} onClick={() => setDeleteTarget(null)}>取消</button>
              <button type="button" className="danger-btn" disabled={deletingNote} onClick={async () => {
                setDeletingNote(true)
                try {
                  if (deleteTarget === 'all') await api.weBot.clearNotes()
                  else if (!await api.weBot.deleteNote(deleteTarget.id)) throw new Error('笔记已不存在或删除失败')
                  setDeleteTarget(null)
                  await refresh()
                } catch (error) { setMessage(`删除笔记失败：${String(error)}`) }
                finally { setDeletingNote(false) }
              }}>{deletingNote ? '删除中…' : '永久删除'}</button>
            </div>
          </div>
        </div>, document.body
      )}
    </div>
  )
}
