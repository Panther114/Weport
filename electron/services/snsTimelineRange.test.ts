import { describe, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ app: { getPath: () => '', isPackaged: false } }))
import { WcdbCore } from './wcdbCore'

describe('WcdbCore.getSnsTimeline', () => {
  it('bounds an open-ended range so the engine pages from the newest post', async () => {
    const native = vi.fn((..._args: unknown[]) => -1)
    const core = Object.assign(Object.create(WcdbCore.prototype), { ensureReady: () => true, wcdbGetSnsTimeline: native, handle: 1 })
    await core.getSnsTimeline(20, 0, undefined, '', 1000, 0)
    await core.getSnsTimeline(20, 0, undefined, '', 0, 0)
    await core.getSnsTimeline(20, 0, undefined, '', 1000, 2000)
    expect(native.mock.calls.map((call) => call.slice(5, 7))).toEqual([[1000, 0x7fffffff], [0, 0], [1000, 2000]])
  })
})
