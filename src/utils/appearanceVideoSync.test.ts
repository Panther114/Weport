import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 背景视频画质/尺寸切换必须在转码完成后自动生效，而不是等到下次启动。
 *
 * 渲染层没有主进程推送通道，所以 refreshVideoQualityInfo() 在 pending 时
 * 轮询（fake timers 驱动），完成后重新读取 appearanceBackgroundPath。
 */

interface HarnessOptions {
  source?: string
  playbackPath?: string
  quality?: 'native' | 'balanced' | 'compact'
  blur?: number
  pending?: boolean
  longEdge?: number
}

function installHarness(options: HarnessOptions = {}) {
  const source = options.source ?? 'C:\\videos\\wall.mp4'
  const state: Record<string, any> = {
    appearanceBackgroundSource: source,
    appearanceBackgroundPath: options.playbackPath ?? 'C:\\cache\\balanced.mp4',
    appearanceBackgroundRejected: '',
    appearanceBackgroundDim: 72,
    appearanceBackgroundBlur: options.blur ?? 0,
    appearanceAccent: 'blue',
    appearanceCustomAccent: '#5b8eff',
    appearanceMode: 'dark',
    appearanceAccentStrength: 'standard',
    appearanceModeAuto: true,
    appearanceBackgroundVideoQuality: options.quality ?? 'balanced',
  }
  let info: Record<string, any> = {
    quality: options.quality ?? 'balanced',
    selectedQuality: options.quality ?? 'balanced',
    demoted: false,
    longEdge: options.longEdge ?? 1920,
    optimized: !options.pending,
    pending: options.pending === true,
    reason: '',
  }
  const get = vi.fn(async (key: string) => {
    if (key === 'appearanceBackgroundVideoInfo') return info
    if (key === 'appearanceBackgroundPath') return state.appearanceBackgroundPath
    return state[key]
  })
  const set = vi.fn(async (key: string, value: unknown) => {
    state[key] = value
    return { success: true }
  })
  const documentElement = {
    style: { setProperty: vi.fn(), removeProperty: vi.fn() },
    dataset: {} as Record<string, string>,
  }
  vi.stubGlobal('document', { documentElement })
  vi.stubGlobal('window', { electronAPI: { config: { get, set } } })
  return {
    source,
    state,
    get,
    set,
    documentElement,
    setInfo(next: Record<string, any>) {
      info = next
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('背景视频画质/尺寸切换无需重启', () => {
  it('polls while the new transcode is pending, then swaps to the new cache path', async () => {
    const h = installHarness({ playbackPath: 'C:\\cache\\balanced.mp4', quality: 'balanced', blur: 0 })
    const appearance = await import('./appearance')
    await appearance.initAppearance()
    expect(appearance.getAppearance().backgroundPlaybackPath).toBe('C:\\cache\\balanced.mp4')

    h.setInfo({
      quality: 'native',
      selectedQuality: 'native',
      demoted: false,
      longEdge: 1920,
      optimized: false,
      pending: true,
      reason: '',
    })
    appearance.setVideoQuality('native')
    await appearance.refreshVideoQualityInfo()
    expect(appearance.getAppearance().videoQualityEffective).toBe('native')
    // 转码进行中继续播放旧缓存，不应提前切回原文件或提前宣告完成。
    expect(appearance.getAppearance().backgroundPlaybackPath).toBe('C:\\cache\\balanced.mp4')

    h.state.appearanceBackgroundPath = 'C:\\cache\\native.mp4'
    h.setInfo({
      quality: 'native',
      selectedQuality: 'native',
      demoted: false,
      longEdge: 1920,
      optimized: true,
      pending: false,
      reason: '',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await flushMicrotasks()

    expect(appearance.getAppearance().backgroundPlaybackPath).toBe('C:\\cache\\native.mp4')
    expect(h.documentElement.dataset.bgKind).toBe('video')
  })

  it('swaps immediately when the target quality cache already exists and stops polling', async () => {
    const h = installHarness({ playbackPath: 'C:\\cache\\balanced.mp4', quality: 'balanced', blur: 0 })
    const appearance = await import('./appearance')
    await appearance.initAppearance()

    h.state.appearanceBackgroundPath = 'C:\\cache\\compact.mp4'
    h.setInfo({
      quality: 'compact',
      selectedQuality: 'compact',
      demoted: false,
      longEdge: 1280,
      optimized: true,
      pending: false,
      reason: '',
    })
    appearance.setVideoQuality('compact')
    await appearance.refreshVideoQualityInfo()

    expect(appearance.getAppearance().backgroundPlaybackPath).toBe('C:\\cache\\compact.mp4')
    const infoCalls = h.get.mock.calls.filter(([key]) => key === 'appearanceBackgroundVideoInfo').length
    await vi.advanceTimersByTimeAsync(5000)
    await flushMicrotasks()
    expect(h.get.mock.calls.filter(([key]) => key === 'appearanceBackgroundVideoInfo').length).toBe(infoCalls)
  })

  it('startup pending transcode also adopts the cache once it completes', async () => {
    const h = installHarness({
      playbackPath: 'C:\\videos\\wall.mp4',
      quality: 'native',
      blur: 0,
      pending: true,
    })
    const appearance = await import('./appearance')
    const initial = await appearance.initAppearance()
    expect(initial.backgroundPlaybackPath).toBe('C:\\videos\\wall.mp4')

    h.state.appearanceBackgroundPath = 'C:\\cache\\native.mp4'
    h.setInfo({
      quality: 'native',
      selectedQuality: 'native',
      demoted: false,
      longEdge: 1920,
      optimized: true,
      pending: false,
      reason: '',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await flushMicrotasks()

    expect(appearance.getAppearance().backgroundPlaybackPath).toBe('C:\\cache\\native.mp4')
  })

  it('replacing or clearing the background cancels a pending poll', async () => {
    const h = installHarness({ playbackPath: 'C:\\cache\\balanced.mp4', quality: 'balanced', blur: 0 })
    const appearance = await import('./appearance')
    await appearance.initAppearance()

    h.setInfo({
      quality: 'native',
      selectedQuality: 'native',
      demoted: false,
      longEdge: 1920,
      optimized: false,
      pending: true,
      reason: '',
    })
    appearance.setVideoQuality('native')
    await appearance.refreshVideoQualityInfo()
    const infoCalls = h.get.mock.calls.filter(([key]) => key === 'appearanceBackgroundVideoInfo').length

    h.state.appearanceBackgroundPath = 'C:\\cache\\native.mp4'
    appearance.setBackgroundPath('')
    await vi.advanceTimersByTimeAsync(5000)
    await flushMicrotasks()

    expect(h.get.mock.calls.filter(([key]) => key === 'appearanceBackgroundVideoInfo').length).toBe(infoCalls)
    expect(appearance.getAppearance().backgroundPlaybackPath).toBe('')
  })
})
