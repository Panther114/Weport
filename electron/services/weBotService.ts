import { BoundedRegexMatcher, normalizeMessageTrigger, type WeBotMessageTrigger } from './weBotRegex'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { randomUUID } from 'crypto'
import { digestCommitId, digestRelevantEvidence, normalizeDigest, type DigestConfig, type DigestState, type DigestBatch } from './weBotDigest'
import {
  collectDueRuns,
  nextRunAfter,
  type WeBotCatchUp,
  type WeBotSchedule,
} from './weBotSchedule'

/** 会话引用（与渲染层 utils/mentionTrigger 的 ChatReference 同形）。 */
export interface WeBotReference {
  id: string
  label: string
  kind: 'group' | 'private' | 'official'
}

export interface WeBotTask {
  trigger?: WeBotMessageTrigger
  triggerState?: { messageIds: string[]; lastTriggeredAt: number }
  triggerError?: string
  digest?: DigestConfig
  digestState?: DigestState
  id: string
  title: string
  description: string
  schedule: WeBotSchedule
  catchUp: WeBotCatchUp
  enabled: boolean
  references: WeBotReference[]
  /** 同一时刻多个任务到期时是否允许并发（默认串行，见 dispatch）。 */
  allowParallel: boolean
  createdAt: number
  updatedAt: number
  /** 下一次**计划**时间；调度推进以它为准，避免重复触发同一时刻。 */
  nextRunAt: number | null
  lastRunAt: number | null
}

export type WeBotRunStatus = 'running' | 'ok' | 'error' | 'skipped'

export interface WeBotRun {
  outcome?: 'committed' | 'no-change' | 'duplicate'
  accountId?: string
  commitId?: string
  id: string
  taskId: string
  taskTitle: string
  scheduledAt: number
  startedAt: number
  finishedAt?: number
  status: WeBotRunStatus
  error?: string
  noteId?: string
  durationMs?: number
}

/**
 * 一次运行留给用户的笔记。
 *
 * 这是 WeBot 真正的输出面：任务跑完不是把整段对话倒给用户，而是在笔记板上
 * 留下一张短的、结构化的卡片。字段刻意保持稳定（见 `version`），因为
 * 它同时通过 HTTP API 与 MCP 对外暴露给第三方集成。
 *
 * v1.0.1 两处收窄（都是用户报的）：
 * - **失败的运行不再落笔记**。失败原因属于「运行记录」，不属于结论板；旧版把
 *   `上次失败：fetch failed` 当成一条笔记铺在结论旁边，用户看到的是一堆噪声。
 * - **没有已读/未读**。`read` 字段已删除；历史数据里的 `read` 在载入时被丢掉。
 *   `status` 保留是因为旧的状态文件里可能有 `error` 笔记，载入时会据此清理。
 */
export interface WeBotNote {
  accountId?: string
  commitId?: string
  version: 1
  id: string
  taskId: string
  taskTitle: string
  runId: string
  createdAt: number
  title: string
  summary: string
  /** 只可能是 `ok`（保留 `error` 仅为读取旧状态文件）。 */
  status: 'ok' | 'error'
  references: WeBotReference[]
  pinned: boolean
}

/**
 * 一次运行结束时给**通知**用的载荷（不是笔记）。
 *
 * 成功时带上刚落盘的笔记；失败时带错误原因 —— 两者都要弹窗，但只有成功的那条
 * 会在笔记板上留下卡片。把「通知」与「笔记」分成两个类型，是因为它们从 v1.0.1
 * 起就不再一一对应了。
 */
export interface WeBotRunNotice {
  status: 'ok' | 'error'
  taskId: string
  taskTitle: string
  createdAt: number
  /** 弹窗正文（成功 = 笔记摘要，失败 = 错误原因）。 */
  summary: string
  /** 成功时存在。 */
  note?: WeBotNote
}

export interface WeBotTriggerMessage { accountId: string; sessionId: string; messageKey: string; text: string; timestamp: number; isSend?: number | null }

export interface WeBotDispatchRequest {
  triggerMessage?: WeBotTriggerMessage
  task: WeBotTask
  run: WeBotRun
  digestBatch?: DigestBatch
}

export interface WeBotDispatchResult {
  /** 简洁的笔记正文（几百字以内），不是完整回答。 */
  summary: string
  title?: string
  /** 本次运行消耗的 token（可选，用于展示）。 */
  tokens?: number
}

export interface WeBotServiceOptions {
  currentAccountId?: () => string
  collectDigest?: (task: WeBotTask, signal: AbortSignal) => Promise<DigestBatch>
  /** 数据目录（通常 {userData}/webot）。 */
  dataDir: string
  /** 派发一次运行。由 appMain 注入，避免本模块直接依赖 agent harness。 */
  dispatch: (request: WeBotDispatchRequest, signal: AbortSignal) => Promise<WeBotDispatchResult>
  /** 运行结束时的通知回调（成功与失败都会调；只有成功会带笔记）。 */
  notify?: (notice: WeBotRunNotice) => void
  /**
   * 一次运行**开始**时的回调。
   *
   * 为什么需要它：定时任务可能跑几分钟，而这期间界面上什么都不会变 ——
   * 用户看到的是「这个任务到点了但没动静」。渲染层收到它就把这条 `running`
   * 记录插进运行日志里（同样的形状，同样的渲染路径）。
   */
  onRunStarted?: (run: WeBotRun) => void
  /**
   * 一次运行**结束**时的回调（成功与失败都会调）。
   *
   * 开始与结束必须成对：失败的运行从 v1.0.1 起不再产生笔记，而渲染层的运行日志
   * 过去是靠「来了新笔记 → 整页重读」才知道跑完了。少了它，一条失败的运行会
   * 永远停在「运行中」。
   */
  onRunFinished?: (run: WeBotRun) => void
  /** 调度 tick 间隔，测试可调小。 */
  tickMs?: number
  /** 运行历史保留条数（默认 400）。 */
  maxRuns?: number
  /** 笔记保留条数（默认 500，置顶的不参与淘汰）。 */
  maxNotes?: number
  now?: () => number
}

interface PersistedState {
  version: 1
  tasks: WeBotTask[]
  runs: WeBotRun[]
  notes: WeBotNote[]
}

const EMPTY_STATE: PersistedState = { version: 1, tasks: [], runs: [], notes: [] }
const MAX_RUNS = 400
const MAX_NOTES = 500

/**
 * 把磁盘上的一条笔记收敛成当前口径，或丢掉它。
 *
 * 两件事在这里发生（v1.0.1）：
 *  1. **失败笔记不再存在**。旧版本给每次失败也写一条 `status: 'error'` 的笔记，
 *     用户报的是「结论板里混着一堆 fetch failed」。载入时直接丢掉，并在
 *     `load()` 里回写一次。
 *  2. **`read` 字段被丢掉**。未读/已读整条功能删掉了，留着这个字段只会让
 *     "笔记是否已读"这种概念在类型里阴魂不散。
 */
function normalizeNote(raw: unknown): WeBotNote | null {
  if (!raw || typeof raw !== 'object') return null
  const note = raw as WeBotNote & { read?: unknown }
  if (note.status === 'error') return null
  if (!note.id || typeof note.id !== 'string') return null
  return {
    version: 1,
    id: note.id,
    taskId: String(note.taskId || ''),
    taskTitle: String(note.taskTitle || ''),
    runId: String(note.runId || ''),
    createdAt: Number(note.createdAt) || 0,
    title: String(note.title || ''),
    summary: String(note.summary || ''),
    status: 'ok',
    references: Array.isArray(note.references)
      ? note.references
          .filter((reference) => reference && typeof reference === 'object')
          .map((reference) => ({
            id: String(reference.id || ''),
            label: String(reference.label || ''),
            kind: reference.kind === 'group' || reference.kind === 'official' ? reference.kind : 'private',
          }))
      : [],
    pinned: note.pinned === true,
    accountId: typeof note.accountId === 'string' ? note.accountId : undefined,
    commitId: typeof note.commitId === 'string' ? note.commitId : undefined,
  }
}

/**
 * WeBot：应用内定时任务调度器。
 *
 * 三条设计约束（都来自产品约束，不是实现偏好）：
 *
 * 1. **串行派发**。多个任务同时到期时默认一个接一个跑。并发的 agent 会同时
 *    抢占同一个 WCDB 宿主与同一份模型配额，结果是全部都变慢甚至互相失败；
 *    需要并发的任务可以单独勾选。
 * 2. **不写微信**。任务只能读聊天记录、只能写自己的笔记 —— 与 Weport 整体的
 *    只读定位一致。
 * 3. **调度状态可恢复**。`nextRunAt` 与运行历史都落盘，进程重启后不会重复
 *    执行也不会漏掉（补偿策略见 weBotSchedule.ts）。
 */
/** Longer than any realistic answer; notes are loaded together as one state file. */
const MAX_NOTE_CHARS = 20000

export class WeBotService {
  private readonly dataDir: string
  private readonly dispatchFn: WeBotServiceOptions['dispatch']
  private readonly notifyFn?: (notice: WeBotRunNotice) => void
  private readonly onRunStartedFn?: (run: WeBotRun) => void
  private readonly onRunFinishedFn?: (run: WeBotRun) => void
  private readonly tickMs: number
  private readonly maxRuns: number
  private readonly maxNotes: number
  private readonly nowFn: () => number
  private readonly currentAccountId?: () => string
  private readonly collectDigest?: WeBotServiceOptions['collectDigest']
  private messageRunQueue: Promise<unknown> = Promise.resolve()
  private readonly regexMatcher = new BoundedRegexMatcher()
  private readonly activeTasks = new Set<string>()

  private state: PersistedState = { ...EMPTY_STATE, tasks: [], runs: [], notes: [] }
  private loaded = false
  private stopping = false
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private readonly running = new Map<string, AbortController>()

  constructor(options: WeBotServiceOptions) {
    this.dataDir = options.dataDir
    this.dispatchFn = options.dispatch
    this.notifyFn = options.notify
    this.onRunStartedFn = options.onRunStarted
    this.onRunFinishedFn = options.onRunFinished
    this.tickMs = Math.max(5_000, options.tickMs ?? 30_000)
    this.maxRuns = Math.max(1, options.maxRuns ?? MAX_RUNS)
    this.maxNotes = Math.max(1, options.maxNotes ?? MAX_NOTES)
    this.nowFn = options.now ?? (() => Date.now())
    this.currentAccountId = options.currentAccountId
    this.collectDigest = options.collectDigest
  }

  // -------------------------------------------------------------------------
  // 持久化
  // -------------------------------------------------------------------------

  private statePath(): string {
    return join(this.dataDir, 'webot.json')
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    try {
      if (!existsSync(this.statePath())) return
      const parsed = JSON.parse(readFileSync(this.statePath(), 'utf8')) as Partial<PersistedState>
      if (!parsed || parsed.version !== 1) return
      this.state = {
        version: 1,
        tasks: Array.isArray(parsed.tasks) ? (parsed.tasks as WeBotTask[]) : [],
        runs: Array.isArray(parsed.runs) ? (parsed.runs as WeBotRun[]) : [],
        notes: Array.isArray(parsed.notes)
          ? parsed.notes.map((note) => normalizeNote(note)).filter((note): note is WeBotNote => note !== null)
          : [],
      }
      let repairedDisabledSchedule = false
      for (const run of this.state.runs) {
        if (run.status === 'running') { run.status = 'skipped'; run.error = '应用重启，未提交的运行已取消。'; run.finishedAt = this.nowFn(); repairedDisabledSchedule = true }
      }
      for (const task of this.state.tasks) {
        if (task?.enabled === false && task.nextRunAt !== null) {
          task.nextRunAt = null
          repairedDisabledSchedule = true
        }
      }
      // 清理是一次性的：只在真的丢了东西时回写，避免每次启动都无谓地写盘。
      if (repairedDisabledSchedule || this.state.notes.length !== (Array.isArray(parsed.notes) ? parsed.notes.length : 0)) this.persist()
    } catch (error) {
      // 损坏的状态文件不能让整个功能崩掉：留空并继续，旧文件保留在磁盘上。
      console.warn('[WeBot] 状态文件无法解析，已从空状态启动:', error)
    }
  }

  private persist(strict = false): void {
    try {
      mkdirSync(dirname(this.statePath()), { recursive: true })
      const tmp = `${this.statePath()}.tmp`
      writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8')
      renameSync(tmp, this.statePath())
    } catch (error) {
      if (strict) throw error
      console.warn('[WeBot] 状态写入失败:', error)
    }
  }

  // -------------------------------------------------------------------------
  // 调度循环
  // -------------------------------------------------------------------------

  start(): void {
    this.stopping = false
    this.load()
    if (this.timer) return
    // 启动时立刻跑一次：把休眠/未运行期间错过的任务按补偿策略补上。
    void this.tick()
    this.timer = setInterval(() => void this.tick(), this.tickMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  stop(): void {
    this.stopping = true
    this.stopScheduler()
    this.regexMatcher.close()
    for (const controller of this.running.values()) controller.abort()
    this.running.clear()
  }

  /** Stop future schedule checks without cancelling a job already in progress. */
  stopScheduler(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * 一次调度检查。
   *
   * 重入保护是必须的：dispatch 可能跑几分钟，下一个 tick 不能在上一次还没
   * 结束时再发一批 —— 否则一个长任务会和自己叠加。
   */
  private async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const now = this.nowFn()
      const due: Array<{ task: WeBotTask; scheduledAt: number }> = []

      for (const task of this.state.tasks) {
        if (!task.enabled || task.trigger) continue
        const dueRuns = collectDueRuns(task.schedule, {
          nowMs: now,
          nextDueMs: task.nextRunAt ?? undefined,
          catchUp: task.catchUp,
          maxRuns: 5,
        })
        // 无论是否补跑，计划点都必须推进到现在之后 —— 否则同一时刻会被
        // 每个 tick 重复判定为「到期」。
        const advanced = nextRunAfter(task.schedule, now)
        if (task.nextRunAt !== advanced) {
          task.nextRunAt = advanced
          task.updatedAt = now
        }
        for (const scheduledAt of dueRuns) due.push({ task, scheduledAt })
      }

      if (due.length > 0) this.persist()

      if (due.length > 0) {
        // 串行执行（除非该任务显式要求并发）：见类注释第 1 条。
        const parallel = due.filter((entry) => entry.task.allowParallel)
        const serial = due.filter((entry) => !entry.task.allowParallel)
        if (parallel.length > 0) await Promise.all(parallel.map((entry) => this.runTask(entry.task, entry.scheduledAt)))
        for (const entry of serial) await this.runTask(entry.task, entry.scheduledAt)
      }
    } catch (error) {
      console.warn('[WeBot] 调度 tick 失败:', error)
    } finally {
      this.ticking = false
    }
  }

  /** 立即执行一次（手动「立即运行」按钮走这条路径）。 */
  async runNow(taskId: string): Promise<{ success: boolean; error?: string }> {
    this.load()
    const task = this.state.tasks.find((item) => item.id === taskId)
    if (!task) return { success: false, error: '任务不存在' }
    if (this.stopping || this.activeTasks.has(task.id)) return { success: false, error: '任务正在运行' }
    const run = await this.runTask(task, this.nowFn())
    return run?.status === 'ok' ? { success: true } : { success: false, error: run?.error || '任务未完成' }
  }

  private async runTask(task: WeBotTask, scheduledAt: number, triggerMessage?: WeBotTriggerMessage): Promise<WeBotRun | undefined> {
    if (this.activeTasks.has(task.id)) return
    this.activeTasks.add(task.id)
    const taskSnapshot = JSON.parse(JSON.stringify(task)) as WeBotTask
    const startedAt = this.nowFn()
    const run: WeBotRun = {
      id: `run-${randomUUID()}`,
      taskId: task.id,
      taskTitle: task.title,
      scheduledAt,
      startedAt,
      status: 'running',
    }
    this.state.runs.unshift(run)
    task.lastRunAt = startedAt
    this.trim()
    this.persist()
    try {
      this.onRunStartedFn?.({ ...run })
    } catch (error) {
      console.warn('[WeBot] 运行开始回调失败:', error)
    }

    const controller = new AbortController()
    this.running.set(run.id, controller)
    let timeout: NodeJS.Timeout | undefined

    try {
      const digest = taskSnapshot.digest
      const assertScope = () => {
        if (taskSnapshot.trigger) {
          const current = this.state.tasks.find(item => item.id === task.id)
          if (this.currentAccountId?.() !== taskSnapshot.trigger.accountId || !current?.enabled || JSON.stringify(current.trigger) !== JSON.stringify(taskSnapshot.trigger)) throw new Error('消息触发任务的账号、开关或规则已变更。')
        }
        if (!digest) return
        if (this.currentAccountId?.() !== digest.scope.accountId) throw new Error('摘要绑定的账号与当前账号不一致。')
        const current = this.state.tasks.find(item => item.id === task.id)
        if (!current || JSON.stringify(current.digest) !== JSON.stringify(digest)) throw new Error('摘要范围已变更，本次结果已取消。')
        if (controller.signal.aborted) throw new Error('已中止')
      }
      assertScope()
      let digestBatch: DigestBatch | undefined
      let commitId: string | undefined
      if (digest) {
        if (!this.collectDigest) throw new Error('摘要证据收集不可用。')
        run.accountId = digest.scope.accountId
        timeout = setTimeout(() => controller.abort(), digest.limits.timeoutMs)
        digestBatch = await this.collectDigest(taskSnapshot, controller.signal)
        assertScope()
        if (digestBatch.evidence.some(row => !digest.scope.sessionIds.includes(row.sessionId))) throw new Error('摘要证据超出任务会话范围。')
        if (digestBatch.evidence.length > digest.limits.maxMessages || digestBatch.evidence.reduce((n, row) => n + row.text.length, 0) > digest.limits.maxInputChars) throw new Error('摘要证据超出费用限制。')
        commitId = digestCommitId(task.id, digest, digestBatch)
        run.commitId = commitId
        if ((task.digestState?.commits || []).includes(commitId)) { run.outcome = 'duplicate'; run.status = 'ok'; return run }
        if (!digestBatch.evidence.some(row => digestRelevantEvidence(digest.template, row.text))) {
          const previous = task.digestState
          task.digestState = { cursors: digestBatch.cursors, lastSuccessAt: this.nowFn(), commits: [...(previous?.commits || []), commitId].slice(-1000) }
          run.outcome = 'no-change'; run.status = 'ok'
          try { this.persist(true) } catch (error) { task.digestState = previous; delete run.outcome; throw error }
          return run
        }
      }
      const result = await this.dispatchFn({ task: taskSnapshot, run: { ...run }, digestBatch, triggerMessage }, controller.signal)
      assertScope()
      if (controller.signal.aborted) throw new Error('已中止')
      if (digest && !String(result.summary || '').trim()) throw new Error('摘要没有返回有效结论。')
      run.status = 'ok'
      run.finishedAt = this.nowFn()
      run.durationMs = run.finishedAt - startedAt
      const note = this.appendNote(task, run, {
        title: result.title || task.title,
        summary: String(result.summary || '').trim() || '（本次运行没有产出内容）',
      })
      run.noteId = note.id
      const previousDigestState = task.digestState
      if (digest && digestBatch && commitId) {
        note.accountId = digest.scope.accountId
        note.commitId = commitId
        task.digestState = { cursors: digestBatch.cursors, lastSuccessAt: this.nowFn(), commits: [...(previousDigestState?.commits || []), commitId].slice(-1000) }
        run.outcome = 'committed'
      }
      try { this.persist(true) } catch (error) {
        this.state.notes = this.state.notes.filter(item => item.id !== note.id)
        task.digestState = previousDigestState
        delete run.noteId
        delete run.outcome
        throw error
      }
      // Notification delivery cannot roll back a successfully committed result.
      try { this.notifyFn?.({ status: 'ok', taskId: task.id, taskTitle: task.title, createdAt: note.createdAt, summary: note.summary, note }) } catch { /* note is durable */ }
    } catch (error) {
      run.status = controller.signal.aborted ? 'skipped' : 'error'
      run.finishedAt = this.nowFn()
      run.durationMs = run.finishedAt - startedAt
      run.error = String((error as Error)?.message || error).slice(0, 500)
      /**
       * 失败**不写笔记**（v1.0.1）。
       *
       * 旧实现在这里也 appendNote 一条 `status: 'error'`：结论板上于是混进
       * 「上次失败：fetch failed」这类卡片，和真正的结论并列。用户要的是两件事
       * 分开 —— 失败看在运行记录里（有完整错误、时刻与耗时），笔记板只放结论。
       * 失败仍然弹窗：那是用户唯一会立刻注意到的通道。
       */
      if (!controller.signal.aborted) this.notifyFn?.({
        status: 'error',
        taskId: task.id,
        taskTitle: task.title,
        createdAt: run.finishedAt,
        summary: run.error || '运行失败',
      })
    } finally {
      if (timeout) clearTimeout(timeout)
      if (!run.finishedAt) { run.finishedAt = this.nowFn(); run.durationMs = run.finishedAt - startedAt }
      this.running.delete(run.id)
      this.activeTasks.delete(task.id)
      this.trim()
      this.persist()
      // 结束回调放在最后：此时这条 run 已经是终态，渲染层拿到就能直接替换掉
      // 那一行「运行中」。
      try {
        this.onRunFinishedFn?.({ ...run })
      } catch (error) {
        console.warn('[WeBot] 运行结束回调失败:', error)
      }
    }
    return run
  }

  private appendNote(
    task: WeBotTask,
    run: WeBotRun,
    content: { title: string; summary: string }
  ): WeBotNote {
    const note: WeBotNote = {
      version: 1,
      id: `note-${randomUUID()}`,
      taskId: task.id,
      taskTitle: task.title,
      runId: run.id,
      createdAt: this.nowFn(),
      title: content.title.slice(0, 120),
      summary: content.summary.length > MAX_NOTE_CHARS
        ? `${content.summary.slice(0, MAX_NOTE_CHARS)}\n\n…（笔记过长，完整内容见运行对话）` : content.summary,
      status: 'ok',
      references: task.references.map((reference) => ({ ...reference })),
      pinned: false,
    }
    this.state.notes.unshift(note)
    return note
  }

  private trim(): void {
    if (this.state.runs.length > this.maxRuns) this.state.runs = this.state.runs.slice(0, this.maxRuns)
    // 置顶的笔记不参与淘汰。
    if (this.state.notes.length > this.maxNotes) {
      const pinned = this.state.notes.filter((note) => note.pinned)
      const rest = this.state.notes.filter((note) => !note.pinned).slice(0, Math.max(0, this.maxNotes - pinned.length))
      this.state.notes = [...pinned, ...rest].sort((a, b) => b.createdAt - a.createdAt)
    }
  }

  // -------------------------------------------------------------------------
  // 任务 CRUD
  // -------------------------------------------------------------------------

  listTasks(): WeBotTask[] {
    this.load()
    return JSON.parse(JSON.stringify(this.state.tasks)) as WeBotTask[]
  }

  createTask(input: Partial<WeBotTask> & { title: string; schedule: WeBotSchedule }): WeBotTask {
    this.load()
    const now = this.nowFn()
    const task: WeBotTask = {
      id: `task-${randomUUID()}`,
      title: String(input.title).trim().slice(0, 80) || '未命名任务',
      description: String(input.description || '').trim().slice(0, 4000),
      schedule: input.schedule,
      trigger: input.trigger ? normalizeMessageTrigger(input.trigger, this.currentAccountId?.() || '') : undefined,
      catchUp: input.catchUp || 'once',
      enabled: input.enabled !== false,
      references: Array.isArray(input.references) ? input.references.slice(0, 20) : [],
      allowParallel: input.allowParallel === true,
      createdAt: now,
      updatedAt: now,
      nextRunAt: input.enabled === false || input.trigger ? null : nextRunAfter(input.schedule, now),
      lastRunAt: null,
      digest: input.digest ? normalizeDigest(input.digest, this.currentAccountId?.() || '', (input.references || []).map(r => r.id)) : undefined,
    }
    this.state.tasks.push(task)
    this.persist()
    return JSON.parse(JSON.stringify(task)) as WeBotTask
  }

  updateTask(id: string, patch: Partial<WeBotTask>): WeBotTask | null {
    this.load()
    const task = this.state.tasks.find((item) => item.id === id)
    if (!task) return null
    if (patch.triggerState !== undefined) throw new Error('消息触发水位由运行记录维护。')
    if (patch.trigger) patch = { ...patch, trigger: normalizeMessageTrigger(patch.trigger, task.trigger?.accountId || this.currentAccountId?.() || '') }
    if (patch.digestState !== undefined) throw new Error('摘要水位由成功提交维护。')
    if (task.digest && patch.digest && JSON.stringify(patch.digest.scope) !== JSON.stringify(task.digest.scope)) throw new Error('摘要来源范围不可修改，请新建任务。')
    if (task.digest && patch.digest && patch.digest.template !== task.digest.template) throw new Error('摘要模板不可修改，请新建任务。')
    if (task.digest && patch.references && JSON.stringify([...new Set(patch.references.map(r => r.id))].sort()) !== JSON.stringify(task.digest.scope.sessionIds)) throw new Error('摘要会话范围不可修改，请新建任务。')
    if (task.digest && patch.digest === undefined && Object.hasOwn(patch, 'digest')) throw new Error('不能移除摘要的账号绑定。')
    if (patch.digest) patch = { ...patch, digest: normalizeDigest(patch.digest, task.digest?.scope.accountId || this.currentAccountId?.() || '', (patch.references || task.references).map(r => r.id)) }
    const scheduleChanged = patch.schedule !== undefined
    Object.assign(task, patch, { id: task.id, updatedAt: this.nowFn() })
    if (scheduleChanged) task.nextRunAt = nextRunAfter(task.schedule, this.nowFn())
    if (!task.enabled || task.trigger) task.nextRunAt = null
    else if (task.nextRunAt === null) task.nextRunAt = nextRunAfter(task.schedule, this.nowFn())
    this.persist()
    return JSON.parse(JSON.stringify(task)) as WeBotTask
  }

  deleteTask(id: string): boolean {
    this.load()
    const before = this.state.tasks.length
    this.state.tasks = this.state.tasks.filter((task) => task.id !== id)
    if (this.state.tasks.length === before) return false
    // 笔记刻意不随任务删除：用户可能把某次结果当作记录长期保留。
    this.persist()
    return true
  }

  reportMessageTriggerError(error: string): void {
    this.load()
    let changed = false
    for (const task of this.state.tasks) {
      if (task.enabled && task.trigger?.accountId === this.currentAccountId?.() && task.triggerError !== error) { task.triggerError = error; changed = true }
    }
    if (changed) this.persist()
  }

  hasMessageTriggers(): boolean {
    return this.listTasks().some(task => task.enabled && task.trigger?.accountId === this.currentAccountId?.())
  }

  async handleIncomingMessage(message: WeBotTriggerMessage): Promise<void> {
    this.load()
    if (this.stopping || message.accountId !== this.currentAccountId?.() || !message.messageKey || message.isSend === 1) return
    for (const task of this.state.tasks) {
      const trigger = task.trigger
      if (!task.enabled || !trigger || trigger.accountId !== message.accountId || message.timestamp < Math.floor(task.createdAt / 1000)) continue
      if (task.references.length && !task.references.some(reference => reference.id === message.sessionId)) continue
      if (task.triggerState?.messageIds.includes(message.messageKey) || this.activeTasks.has(task.id)) continue
      if (task.triggerState && this.nowFn() - task.triggerState.lastTriggeredAt < trigger.cooldownSeconds * 1000) continue
      const frozen = JSON.stringify(trigger)
      let matched = false
      try {
        matched = await this.regexMatcher.match(trigger.pattern, trigger.flags, message.text)
        if (task.triggerError) { delete task.triggerError; this.persist() }
      } catch (error) {
        const detail = String((error as Error)?.message || error)
        if (task.triggerError !== detail) { task.triggerError = detail; this.persist() }
        continue
      }
      if (!matched || message.accountId !== this.currentAccountId?.() || !task.enabled || frozen !== JSON.stringify(task.trigger) || !this.state.tasks.includes(task)) continue
      const previousTriggerState = task.triggerState
      task.triggerState = { messageIds: [...(task.triggerState?.messageIds || []), message.messageKey].slice(-1000), lastTriggeredAt: this.nowFn() }
      try { this.persist(true) } catch (error) { task.triggerState = previousTriggerState; throw error } // Commit before any chargeable call.
      const execute = async () => {
        if (this.stopping || !task.enabled || message.accountId !== this.currentAccountId?.() || frozen !== JSON.stringify(task.trigger) || !this.state.tasks.includes(task)) return
        await this.runTask(task, this.nowFn(), message)
      }
      if (task.allowParallel) void execute().catch(error => console.error('[WeBot] Message run failed:', error))
      else this.messageRunQueue = this.messageRunQueue.then(execute).catch(error => console.error('[WeBot] Message run failed:', error))
    }
  }

  /** 有启用中的任务时，退出前应提醒用户（托盘「退出」会停止调度）。 */
  hasEnabledTasks(): boolean {
    this.load()
    return this.state.tasks.some((task) => task.enabled)
  }

  // -------------------------------------------------------------------------
  // 运行历史与笔记（笔记同时是对外暴露的读面）
  // -------------------------------------------------------------------------

  listRuns(taskId?: string, limit = 100): WeBotRun[] {
    this.load()
    const runs = taskId ? this.state.runs.filter((run) => run.taskId === taskId) : this.state.runs
    return runs.slice(0, Math.max(1, Math.min(500, limit))).map((run) => ({ ...run }))
  }

  listNotes(options: { taskId?: string; limit?: number } = {}): WeBotNote[] {
    this.load()
    // 失败笔记在载入时就被清掉了，这里再过滤一次是防御：任何路径写进来的
    // `error` 都不该出现在结论板上（这是用户的明确要求）。
    let notes = this.state.notes.filter((note) => note.status !== 'error')
    if (options.taskId) notes = notes.filter((note) => note.taskId === options.taskId)
    return notes.slice(0, Math.max(1, Math.min(500, options.limit ?? 200))).map((note) => ({ ...note }))
  }

  getNote(id: string): WeBotNote | null {
    this.load()
    const note = this.state.notes.find((item) => item.id === id)
    if (!note || note.status === 'error') return null
    return { ...note }
  }

  /** 置顶是笔记**唯一**的状态（v1.0.1 起已读/未读整条功能删除）。 */
  updateNote(id: string, patch: { pinned?: boolean }): WeBotNote | null {
    this.load()
    const note = this.state.notes.find((item) => item.id === id)
    if (!note || note.status === 'error') return null
    if (patch.pinned !== undefined) note.pinned = patch.pinned === true
    this.persist()
    return { ...note }
  }

  /**
   * 逐条删除（笔记卡片右上角的 ✕）。
   *
   * 为什么要有它：旧版只有「清空全部」，用户想丢掉一条过期结论只能把整个板子
   * 清掉 —— 这是把"删除"这个动作的粒度做错了。
   */
  deleteNote(id: string): boolean {
    this.load()
    const before = this.state.notes.length
    this.state.notes = this.state.notes.filter((note) => note.id !== id)
    if (this.state.notes.length === before) return false
    this.persist()
    return true
  }

  clearNotes(): number {
    this.load()
    const removed = this.state.notes.length
    this.state.notes = []
    this.persist()
    return removed
  }
}
