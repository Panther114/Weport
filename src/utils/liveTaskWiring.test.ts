import { beforeEach, describe, expect, it } from 'vitest'
import { applyUpdateDownloadProgress, hydrateFromSnapshots } from './liveTaskWiring'
import { LIVE_TASK, liveTask, resetAllLiveTasks } from './liveTask'

/**
 * 主进程快照 → 本地 store 的灌入规则（v1.0.1）。
 *
 * 这是"窗口被销毁重建后进度还在不在"的唯一入口。两条规则必须分开：
 * - **运行中的快照永远灌**：那正是要找回来的东西；
 * - **过期的终态不灌**：主进程里躺着一个三天前的"生成完成"，重建后的界面
 *   不该冒出一张属于上个世纪的完成卡片。
 */

beforeEach(() => {
  resetAllLiveTasks()
})

it.each([LIVE_TASK.snsCacheMigration, LIVE_TASK.annualReport, LIVE_TASK.dualReport])(
  'recovers %s progress after renderer recreation', key => {
    hydrateFromSnapshots({ [key]: { status: 'running', progress: 42, detail: { current: 42, total: 100 } } })
    expect(liveTask(key).getState()).toMatchObject({ status: 'running', progress: 42, detail: { current: 42 } })
    hydrateFromSnapshots({ [key]: { status: 'done', progress: 100, finishedAt: Date.now() } })
    expect(liveTask(key).getState().status).toBe('done')
  }
)

describe('updater window recreation', () => {
  it('restores active download metadata and retains it through subsequent progress events', () => {
    const updateInfo = { version: '2.0.0', releaseNotes: 'Fixture notes' }
    hydrateFromSnapshots({ [LIVE_TASK.updateDownload]: { status: 'running', stage: 'downloading', progress: 23, detail: { updateInfo } } })
    applyUpdateDownloadProgress({ percent: 37, transferred: 220, total: 600 })
    expect(liveTask(LIVE_TASK.updateDownload).getState()).toMatchObject({ status: 'running', progress: 37,
      detail: { updateInfo, transferred: 220, total: 600 } })
  })
  it('restores a recent download failure with the same release and retry details', () => {
    const now = Date.now()
    hydrateFromSnapshots({ [LIVE_TASK.updateDownload]: { status: 'failed', stage: 'downloading', progress: 53,
      finishedAt: now, error: 'checksum mismatch', detail: { updateInfo: { version: '2.0.0' } } } }, now)
    expect(liveTask(LIVE_TASK.updateDownload).getState()).toMatchObject({ status: 'failed', error: 'checksum mismatch',
      detail: { updateInfo: { version: '2.0.0' } } })
  })
})

describe('运行中的快照总是被采纳', () => {
  it('rehydrates index and database maintenance jobs after the renderer is rebuilt', () => {
    for (const key of [LIVE_TASK.searchIndex, LIVE_TASK.databaseMaintenance]) {
      hydrateFromSnapshots({ [key]: { status: 'running', stage: 'work', progress: 25, message: '后台任务', startedAt: 1000 } })
      expect(liveTask(key).getState()).toMatchObject({ status: 'running', message: '后台任务', startedAt: 1000 })
    }
  })
  it('空 store 会被填成运行中（这正是窗口重建的场景）', () => {
    hydrateFromSnapshots({
      [LIVE_TASK.wecloneGenerate]: {
        status: 'running',
        stage: 'generate',
        progress: 62,
        message: '已提炼 12/48 段历史',
        logs: ['扫描会话 1/189'],
        startedAt: 1000,
      },
    })
    const state = liveTask(LIVE_TASK.wecloneGenerate).getState()
    expect(state.status).toBe('running')
    expect(state.progress).toBe(62)
    expect(state.logs).toEqual(['扫描会话 1/189'])
  })

  it('本地更新的状态不会被旧快照盖回去', () => {
    liveTask(LIVE_TASK.export).update({ status: 'done', progress: 100, message: '导出完成' })
    hydrateFromSnapshots({
      [LIVE_TASK.export]: { status: 'running', progress: 20, message: '旧的' },
    })
    expect(liveTask(LIVE_TASK.export).getState().status).toBe('done')
  })
})

describe('终态快照有有效期', () => {
  const now = 10_000_000
  it('finishes the same active run after suspension even when its terminal snapshot has aged out', () => {
    hydrateFromSnapshots({ [LIVE_TASK.searchIndex]: { status: 'running', startedAt: 1000, progress: 20 } }, now)
    hydrateFromSnapshots({ [LIVE_TASK.searchIndex]: { status: 'done', startedAt: 1000, finishedAt: now - 600000, progress: 100 } }, now)
    expect(liveTask(LIVE_TASK.searchIndex).getState().status).toBe('done')
  })

  it('刚结束的终态会被采纳（用户刚点完取消，马上切回来）', () => {
    hydrateFromSnapshots(
      { [LIVE_TASK.wecloneGenerate]: { status: 'aborted', message: '已取消', finishedAt: now - 5_000, progress: 40 } },
      now
    )
    expect(liveTask(LIVE_TASK.wecloneGenerate).getState().status).toBe('aborted')
  })

  it('几小时前的终态不会被灌进来（否则界面会冒出一张过期的完成卡片）', () => {
    hydrateFromSnapshots(
      {
        [LIVE_TASK.wecloneGenerate]: {
          status: 'done',
          message: '生成完成',
          finishedAt: now - 3 * 60 * 60 * 1000,
          progress: 100,
        },
      },
      now
    )
    expect(liveTask(LIVE_TASK.wecloneGenerate).getState().status).toBe('idle')
  })

  it('没有 finishedAt 的终态也当作过期（时间不明就不敢显示）', () => {
    hydrateFromSnapshots({ [LIVE_TASK.export]: { status: 'done', message: '导出完成', progress: 100 } }, now)
    expect(liveTask(LIVE_TASK.export).getState().status).toBe('idle')
  })
})

describe('坏输入不影响其它任务', () => {
  it('null / 非对象 / 未知状态一律忽略', () => {
    expect(() => hydrateFromSnapshots(null)).not.toThrow()
    expect(() => hydrateFromSnapshots(undefined)).not.toThrow()
    expect(() => hydrateFromSnapshots({ [LIVE_TASK.export]: { status: 'weird' } })).not.toThrow()
    expect(liveTask(LIVE_TASK.export).getState().status).toBe('idle')
  })

  it('idle 的快照不会把本地运行中的状态清掉（快照可能比本地旧）', () => {
    liveTask(LIVE_TASK.connect).update({ status: 'running', message: '正在连接…' })
    hydrateFromSnapshots({ [LIVE_TASK.connect]: { status: 'idle', progress: 0, message: '' } })
    expect(liveTask(LIVE_TASK.connect).getState().status).toBe('running')
  })

  it('只灌认识的任务键，未知键被忽略', () => {
    hydrateFromSnapshots({ 'some.other.task': { status: 'running', progress: 50, message: 'x' } })
    expect(liveTask(LIVE_TASK.export).getState().status).toBe('idle')
  })
})
