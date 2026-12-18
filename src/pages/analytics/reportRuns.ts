/**
 * 年度报告 / 双人报告的模块级运行器。
 *
 * 生成过程可能持续数秒到数十秒，而报告页面在切换标签页时会卸载
 * （AGENTS.md 铁律 3）。所以进度发布到 `liveTask`，进行中的 promise 和
 * 最近一次结果放在模块作用域：组件卸载不影响主进程继续生成，回到页面时
 * 直接读最近结果即可恢复进度、报告或错误。
 */
import { LIVE_TASK, liveTask } from '../../utils/liveTask'
import type { AnnualReportData } from './AnnualReportView'
import type { ContactRanking, DualReportData } from './DualReportView'

export interface AnnualRunResult {
  /** 选中的年份键 */
  key: string
  year: number
  data?: AnnualReportData
  error?: string
}

export interface DualRunResult {
  /** 好友 + 年份的组合键 */
  key: string
  friend: ContactRanking
  year: number
  data?: DualReportData
  error?: string
}

/**
 * 账号纪元：切换微信账号时加一。旧纪元里启动的生成即使晚到，也不会把上一个账号的
 * 报告写成"最近结果"，避免切换账号后在新账号下看到旧账号的报告。
 */
let epoch = 0

/** 切换账号时调用：丢弃最近结果，旧账号的在途生成完成后也不再回填。 */
export function clearReportRuns(): void {
  epoch += 1
  annualLast = null
  dualLast = null
  annualInFlight = null
  dualInFlight = null
  annualPendingYear = null
  dualPending = null
  liveTask(LIVE_TASK.annualReport).update({ status: 'idle', reset: true })
  liveTask(LIVE_TASK.dualReport).update({ status: 'idle', reset: true })
}

let annualInFlight: Promise<AnnualRunResult> | null = null
let annualLast: AnnualRunResult | null = null
let annualPendingYear: number | null = null

let dualInFlight: Promise<DualRunResult> | null = null
let dualLast: DualRunResult | null = null
let dualPending: { friend: ContactRanking; year: number } | null = null

/** 最近一次完成的年度报告结果（模块级，跨卸载保留） */
export function getAnnualRunResult(): AnnualRunResult | null {
  return annualLast
}

/** 正在进行的年度报告年份（重新挂载时恢复选中项用） */
export function getAnnualPendingYear(): number | null {
  return annualPendingYear
}

/** 最近一次完成的双人报告结果 */
export function getDualRunResult(): DualRunResult | null {
  return dualLast
}

/** 正在进行的双人报告目标（重新挂载时恢复生成中页面用） */
export function getDualPending(): { friend: ContactRanking; year: number } | null {
  return dualPending
}

/** 启动年度报告生成；已有任务在跑时直接返回同一个 promise */
export function runAnnualReport(year: number): Promise<AnnualRunResult> {
  if (annualInFlight) return annualInFlight
  const key = String(year)
  const task = liveTask(LIVE_TASK.annualReport)
  const started = epoch
  const live = () => started === epoch
  annualPendingYear = year
  task.update({ status: 'running', reset: true, progress: 0, message: '准备生成…' })
  const run = (async (): Promise<AnnualRunResult> => {
    let off: (() => void) | undefined
    off = window.electronAPI.annualReport.onProgress((p) => {
      if (live()) task.update({ status: 'running', progress: Number(p?.progress) || 0, message: p?.status || '生成中…' })
    })
    try {
      const r = await window.electronAPI.annualReport.generateReport(year)
      if (r.success && r.data) {
        const result: AnnualRunResult = { key, year, data: r.data }
        if (live()) {
          annualLast = result
          task.update({ status: 'done' })
        }
        return result
      }
      const error = r.error || '报告生成失败'
      const result: AnnualRunResult = { key, year, error }
      if (live()) {
        annualLast = result
        task.update({ status: 'failed', error })
      }
      return result
    } catch (e) {
      const error = String(e)
      const result: AnnualRunResult = { key, year, error }
      if (live()) {
        annualLast = result
        task.update({ status: 'failed', error })
      }
      return result
    } finally {
      off?.()
      if (live()) {
        annualPendingYear = null
        annualInFlight = null
      }
    }
  })()
  annualInFlight = run
  return run
}

/** 启动双人报告生成；已有任务在跑时直接返回同一个 promise */
export function runDualReport(friend: ContactRanking, year: number): Promise<DualRunResult> {
  if (dualInFlight) return dualInFlight
  const key = `${friend.username}:${year}`
  const task = liveTask(LIVE_TASK.dualReport)
  const started = epoch
  const live = () => started === epoch
  dualPending = { friend, year }
  task.update({ status: 'running', reset: true, message: '准备生成…' })
  const run = (async (): Promise<DualRunResult> => {
    let off: (() => void) | undefined
    off = window.electronAPI.dualReport.onProgress((p) => {
      if (live()) task.update({ status: 'running', message: p?.status || '生成中…' })
    })
    try {
      const r = await window.electronAPI.dualReport.generateReport(friend.username, year)
      if (r.success && r.data) {
        const result: DualRunResult = { key, friend, year, data: r.data }
        if (live()) {
          dualLast = result
          task.update({ status: 'done' })
        }
        return result
      }
      const error = r.error || '报告生成失败'
      const result: DualRunResult = { key, friend, year, error }
      if (live()) {
        dualLast = result
        task.update({ status: 'failed', error })
      }
      return result
    } catch (e) {
      const error = String(e)
      const result: DualRunResult = { key, friend, year, error }
      if (live()) {
        dualLast = result
        task.update({ status: 'failed', error })
      }
      return result
    } finally {
      off?.()
      if (live()) {
        dualPending = null
        dualInFlight = null
      }
    }
  })()
  dualInFlight = run
  return run
}
