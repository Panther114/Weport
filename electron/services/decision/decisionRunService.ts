/**
 * WeportAI 决策模式（v1.3.6 实验功能）：用决策模型逐条判断聊天记录。
 *
 * 任务跑在主进程，切页或关闭窗口不影响它；结果按账号保存在 AI 数据目录的 `decisions/` 下。
 * 消息只经 `chatService.getMessages`（锁定守卫之内）读取；已保存的结果在每次读取时
 * 再按当前锁定状态过滤，因此事后锁定的聊天与消息不会从旧结果里漏出来。
 */
import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readdirSync, unlinkSync } from 'fs'
import { join } from 'path'
import { readJsonTolerant, writeJsonAtomic } from '../atomicJson'
import type { Message } from '../chatService'
import type { PrivacyLockService } from '../privacyLockService'
import { DecisionUnavailableError, type DecisionClient } from './decisionClient'
import { buildMessageRequest, judgeableText, MESSAGE_BATCH_SIZE, parseLabels, readMessageAnswer, type DecisionRow } from './messageDecision'

export const MAX_RUN_MESSAGES = 20_000
/** 低于这个匹配度的消息不保存；界面上的严格度只在保存下来的范围内调整。 */
export const MIN_KEPT_SCORE = 0.3
const MAX_SESSIONS = 50
const PAGE = 500
const CONCURRENCY = 4
const MAX_FAILED_BATCHES = 5

export interface DecisionSpec {
  mode: 'filter' | 'classify'
  /** 筛选条件。 */
  criterion: string
  /** 归类的类别，每行一个。 */
  labels: string
  sessions: Array<{ id: string; name: string }>
  /** 秒；0 表示不限。 */
  from: number
  to: number
  sender: 'all' | 'me' | 'others'
}

export interface DecisionHit {
  sessionId: string
  sessionName: string
  localId: string
  serverId: string
  createTime: number
  sender: string
  text: string
  score: number
  label?: string
}

export interface DecisionRunMeta {
  id: string
  title: string
  createdAt: number
  finishedAt?: number
  status: 'running' | 'done' | 'failed' | 'aborted'
  spec: DecisionSpec
  /** 读取到的消息数。 */
  scanned: number
  /** 需要判断的文字消息数。 */
  total: number
  judged: number
  /** 请求失败、没有得到结论的消息数。 */
  undecided: number
  /** 达到上限，只判断了较新的消息。 */
  truncated: boolean
  model: string
  fallbackReason: string
  inputTokens: number
  failedSessions: string[]
  error?: string
}
export interface DecisionRun extends DecisionRunMeta { hits: DecisionHit[] }

export interface DecisionRunDeps {
  accountId(): string
  dataDir(accountId: string): string
  getMessages(sessionId: string, offset: number, limit: number, startMs: number, endMs: number, ascending: boolean): Promise<{ success: boolean; messages?: Message[]; hasMore?: boolean; nextOffset?: number; error?: string }>
  locks: Pick<PrivacyLockService, 'isSessionLocked' | 'isMessageLocked'>
  createClient(): DecisionClient
  onChange(run: DecisionRunMeta, matched: number): void
}

interface Candidate { sessionId: string; sessionName: string; message: Message; text: string }

const RUN_ID = /^[0-9a-f-]{36}$/

const pad = (value: number) => String(value).padStart(2, '0')
function timeText(seconds: number): string {
  const d = new Date(seconds * 1000)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function senderOf(message: Message, sessionName: string, sessionId: string): string {
  if (message.isSend === 1) return '我'
  if (!sessionId.endsWith('@chatroom')) return sessionName
  return String(message.senderDisplayName || message.senderUsername || '').trim() || sessionName
}

export function normalizeSpec(input: Partial<DecisionSpec> | undefined): DecisionSpec {
  const seen = new Set<string>()
  const sessions = (Array.isArray(input?.sessions) ? input.sessions : [])
    .map((item) => ({ id: String(item?.id || '').trim(), name: String(item?.name || item?.id || '').slice(0, 120) }))
    .filter((item) => item.id && !seen.has(item.id) && Boolean(seen.add(item.id)))
  const spec: DecisionSpec = {
    mode: input?.mode === 'classify' ? 'classify' : 'filter',
    criterion: String(input?.criterion || '').trim().slice(0, 500),
    labels: String(input?.labels || '').trim().slice(0, 3000),
    sessions,
    from: Math.max(0, Math.floor(Number(input?.from) || 0)),
    to: Math.max(0, Math.floor(Number(input?.to) || 0)),
    sender: input?.sender === 'me' || input?.sender === 'others' ? input.sender : 'all',
  }
  if (!sessions.length) throw new Error('请至少选择一个会话')
  if (sessions.length > MAX_SESSIONS) throw new Error(`一次最多选择 ${MAX_SESSIONS} 个会话`)
  if (spec.from && spec.to && spec.from > spec.to) throw new Error('开始日期不能晚于结束日期')
  if (spec.mode === 'filter' && !spec.criterion) throw new Error('请填写筛选条件')
  if (spec.mode === 'classify' && parseLabels(spec.labels).length < 2) throw new Error('请至少填写两个类别')
  return spec
}

function csvCell(value: unknown): string {
  const text = String(value ?? '')
  // 以 = + - @ 开头的单元格会被表格软件当成公式执行。
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}
export function toCsv(rows: unknown[][]): string {
  return '\ufeff' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

export class DecisionRunService {
  private active: { run: DecisionRun; account: string; controller: AbortController } | null = null

  constructor(private readonly deps: DecisionRunDeps) {}

  private dir(account: string): string { return join(this.deps.dataDir(account), 'decisions') }

  private load(id: string): DecisionRun | null {
    if (!RUN_ID.test(id)) return null
    const account = this.deps.accountId()
    if (this.active?.run.id === id && this.active.account === account) return this.active.run
    const file = join(this.dir(account), `${id}.json`)
    if (!existsSync(file)) return null
    const run = readJsonTolerant<DecisionRun>(file).value
    if (!run || !Array.isArray(run.hits) || !run.spec) return null
    // 上次运行时应用被关闭：它不可能还在继续。
    if (run.status === 'running') { run.status = 'aborted'; run.error = '应用关闭时任务尚未完成' }
    return run
  }

  private visible(run: DecisionRun): DecisionRun {
    const { locks } = this.deps
    return {
      ...run,
      spec: { ...run.spec, sessions: run.spec.sessions.filter((item) => !locks.isSessionLocked(item.id)) },
      hits: run.hits.filter((hit) => !locks.isSessionLocked(hit.sessionId) && !locks.isMessageLocked(hit.sessionId, hit)),
    }
  }

  list(): DecisionRunMeta[] {
    const account = this.deps.accountId()
    const dir = this.dir(account)
    const ids = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)) : []
    if (this.active?.account === account && !ids.includes(this.active.run.id)) ids.push(this.active.run.id)
    return ids.flatMap((id) => {
      const run = this.load(id)
      if (!run) return []
      const { hits: _hits, ...meta } = this.visible(run)
      return [meta]
    }).sort((a, b) => b.createdAt - a.createdAt)
  }

  get(id: string): DecisionRun | null {
    const run = this.load(String(id || ''))
    return run && this.visible(run)
  }

  remove(id: string): void {
    if (!RUN_ID.test(id)) return
    if (this.active?.run.id === id) throw new Error('请先停止正在运行的任务')
    const file = join(this.dir(this.deps.accountId()), `${id}.json`)
    if (existsSync(file)) unlinkSync(file)
  }

  cancel(): void { this.active?.controller.abort() }

  isRunning(): boolean { return this.active !== null }

  exportCsv(id: string, minScore: number): string {
    const run = this.get(id)
    if (!run) throw new Error('找不到这次决策')
    const classify = run.spec.mode === 'classify'
    const rows = run.hits.filter((hit) => classify || hit.score >= minScore).sort((a, b) => a.createTime - b.createTime)
    return toCsv([
      ['时间', '会话', '发送者', '内容', ...(classify ? ['类别', '置信度'] : ['匹配度'])],
      ...rows.map((hit) => [timeText(hit.createTime), hit.sessionName, hit.sender, hit.text, ...(classify ? [hit.label || '未归类'] : []), hit.score.toFixed(2)]),
    ])
  }

  start(input: Partial<DecisionSpec>): { id: string; done: Promise<DecisionRunMeta> } {
    if (this.active) throw new Error('已有决策任务正在运行，请等待完成或先停止')
    const spec = normalizeSpec(input)
    const account = this.deps.accountId()
    if (!account) throw new Error('请先连接微信账号')
    const run: DecisionRun = {
      id: randomUUID(),
      title: spec.mode === 'filter' ? spec.criterion.replace(/\s+/g, ' ').slice(0, 40) : parseLabels(spec.labels).map((label) => label.name).join(' / ').slice(0, 40),
      createdAt: Date.now(), status: 'running', spec,
      scanned: 0, total: 0, judged: 0, undecided: 0, truncated: false,
      model: '', fallbackReason: '', inputTokens: 0, failedSessions: [], hits: [],
    }
    mkdirSync(this.dir(account), { recursive: true })
    // 先落盘再占用运行位：磁盘写不进去时不能留下一个永远不结束的任务。
    this.save(account, run)
    const active = this.active = { run, account, controller: new AbortController() }
    const done = this.execute(active).then(() => {
      const { hits: _hits, ...meta } = run
      return meta
    })
    return { id: run.id, done }
  }

  private save(account: string, run: DecisionRun): void {
    writeJsonAtomic(join(this.dir(account), `${run.id}.json`), run)
  }

  private notify(run: DecisionRun): void {
    const { hits, ...meta } = run
    this.deps.onChange(meta, run.spec.mode === 'classify' ? hits.length : hits.filter((hit) => hit.score >= 0.5).length)
  }

  private async execute(active: { run: DecisionRun; account: string; controller: AbortController }): Promise<void> {
    const { run, account, controller: { signal } } = active
    const check = () => {
      signal.throwIfAborted()
      if (this.deps.accountId() !== account) throw new Error('账号已切换，任务已停止')
    }
    try {
      this.notify(run)
      const client = this.deps.createClient()
      const candidates = await this.collect(run, check)
      run.total = candidates.length
      this.notify(run)
      if (!run.scanned && run.failedSessions.length === run.spec.sessions.length) throw new Error('无法读取所选会话，请检查微信连接')
      await this.judge(run, account, candidates, signal, check, client)
      run.status = 'done'
    } catch (error) {
      run.status = signal.aborted ? 'aborted' : 'failed'
      if (!signal.aborted) run.error = error instanceof Error ? error.message : String(error)
    } finally {
      run.finishedAt = Date.now()
      run.hits.sort((a, b) => b.createTime - a.createTime)
      try {
        this.save(account, run)
      } catch (error) {
        run.status = 'failed'
        run.error = `结果保存失败：${error instanceof Error ? error.message : String(error)}`
      }
      this.active = null
      this.notify(run)
    }
  }

  private async collect(run: DecisionRun, check: () => void): Promise<Candidate[]> {
    const { spec } = run
    const out: Candidate[] = []
    const perSession = Math.floor(MAX_RUN_MESSAGES / spec.sessions.length)
    for (const { id, name } of spec.sessions) {
      const seen = new Set<string>()
      let taken = 0
      for (let offset = 0; ;) {
        check()
        const page = await this.deps.getMessages(id, offset, PAGE, spec.from * 1000, spec.to * 1000, false)
        if (!page.success) { run.failedSessions.push(name); break }
        const rows = page.messages || []
        for (const message of rows) {
          const key = message.messageKey || `${message.localIdRaw ?? message.localId}@${message.createTime}`
          if (seen.has(key) || (spec.from && message.createTime < spec.from) || (spec.to && message.createTime > spec.to)) continue
          seen.add(key)
          run.scanned += 1
          if (spec.sender !== 'all' && (message.isSend === 1) !== (spec.sender === 'me')) continue
          const text = judgeableText(message)
          if (!text) continue
          if (taken >= perSession) { run.truncated = true; break }
          taken += 1
          out.push({ sessionId: id, sessionName: name, message, text })
        }
        const next = Number(page.nextOffset ?? offset + rows.length)
        if (taken >= perSession && page.hasMore) run.truncated = true
        if (taken >= perSession || !page.hasMore) break
        if (next <= offset) { run.failedSessions.push(name); break }
        offset = next
        this.notify(run)
      }
    }
    return out
  }

  private async judge(run: DecisionRun, account: string, candidates: Candidate[], signal: AbortSignal, check: () => void, client: DecisionClient): Promise<void> {
    const labels = run.spec.mode === 'classify' ? parseLabels(run.spec.labels) : undefined
    const row = (item: Candidate): DecisionRow => ({ sender: senderOf(item.message, item.sessionName, item.sessionId), time: timeText(item.message.createTime), text: item.text })

    const batches: Array<{ rows: Candidate[]; context: Candidate[] }> = []
    for (const { id } of run.spec.sessions) {
      const rows = candidates.filter((item) => item.sessionId === id).reverse()
      for (let index = 0; index < rows.length; index += MESSAGE_BATCH_SIZE) {
        batches.push({ rows: rows.slice(index, index + MESSAGE_BATCH_SIZE), context: rows.slice(Math.max(0, index - 4), index) })
      }
    }
    // 从最近的消息开始判断：中途停止时，已有结果也是用户最可能需要的那部分。
    batches.sort((a, b) => b.rows[0].message.createTime - a.rows[0].message.createTime)

    // 任务可能持续几分钟，用户会在中途锁定聊天：每批发送前都按当前状态再过滤一次。
    const unlocked = ({ sessionId, message }: Candidate) => !this.deps.locks.isSessionLocked(sessionId) &&
      !this.deps.locks.isMessageLocked(sessionId, { localId: String(message.localIdRaw ?? message.localId), createTime: message.createTime, serverId: String(message.serverIdRaw ?? message.serverId ?? '') })

    let failedBatches = 0
    let savedAt = Date.now()
    const worker = async () => {
      for (let batch = batches.shift(); batch; batch = batches.shift()) {
        check()
        const rows = batch.rows.filter(unlocked)
        run.total -= batch.rows.length - rows.length
        if (!rows.length) continue
        const request = buildMessageRequest(rows[0].sessionName, rows.map(row), batch.context.filter(unlocked).map(row), labels ? { labels } : { criterion: run.spec.criterion })
        let answers: Awaited<ReturnType<DecisionClient['ask']>> = {}
        try {
          answers = await client.ask(request.state, request.questions, signal)
          failedBatches = 0
        } catch (error) {
          if (signal.aborted || error instanceof DecisionUnavailableError) throw error
          if (++failedBatches >= MAX_FAILED_BATCHES) throw error
        }
        check()
        rows.forEach((item, index) => {
          const answer = readMessageAnswer(answers, index, labels)
          if (!answer) { run.undecided += 1; return }
          run.judged += 1
          if (!labels && answer.score < MIN_KEPT_SCORE) return
          const { message } = item
          run.hits.push({
            sessionId: item.sessionId, sessionName: item.sessionName,
            localId: String(message.localIdRaw ?? message.localId), serverId: String(message.serverIdRaw ?? message.serverId ?? ''),
            createTime: message.createTime, sender: senderOf(message, item.sessionName, item.sessionId),
            text: item.text.slice(0, 2000), ...answer,
          })
        })
        run.model = client.usedModels.join(' → ')
        run.fallbackReason = client.fallbackReason
        run.inputTokens = client.inputTokens
        if (Date.now() - savedAt > 15_000) { savedAt = Date.now(); this.save(account, run) }
        this.notify(run)
      }
    }
    const results = await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, () => worker().catch((error) => {
      batches.length = 0
      throw error
    })))
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
  }
}
