import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DecisionInputError, DecisionUnavailableError } from './decision/decisionClient'
import { exportSnsImages, safeFolderName, type SnsImageExportDeps } from './snsImageExport'

const T0 = Math.floor(new Date(2026, 0, 1, 12).getTime() / 1000)
// 450 条动态、三位发布者（两位同名），每条两张图片，部分时间戳相同。
const posts = Array.from({ length: 450 }, (_, i) => ({
  id: `p${i}`, username: `u${i % 3}`, nickname: ['小明', '小明', 'A/B'][i % 3], createTime: T0 - Math.floor(i / 5) * 60, contentDesc: i ? '文字' : '=cmd', likes: [], comments: [],
  media: [{ url: `img-${i}-0`, thumb: `t-${i}-0` }, { url: `img-${i}-1`, thumb: `t-${i}-1` }, ...(i === 0 ? [{ url: 'video-0', thumb: 'x' }] : [])],
})) as any[]

describe('moments image export', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sns-img-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const deps = (overrides: Partial<SnsImageExportDeps> = {}): SnsImageExportDeps => ({
    getTimeline: async (limit, offset, usernames, _keyword, start = 0, end = 0) => ({ success: true, timeline: posts.filter((p) => (!usernames || usernames.includes(p.username)) && p.createTime >= start && (!end || p.createTime <= end)).slice(offset, offset + limit) }),
    downloadImage: async (url) => ({ success: true, data: Buffer.from(url), contentType: 'image/png' }),
    isVideoUrl: (url) => url.startsWith('video'),
    encodeForDecision: (data) => `data:${data}`,
    createClient: () => ({ ask: async () => ({ match: { score: 0.9 } }), usedModels: ['jev-1.16'], fallbackReason: '' }),
    ...overrides,
  })
  const files = (root: string) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !e.name.endsWith('.csv'))

  it('exports every image once, without videos, into separate author folders', async () => {
    const result = await exportSnsImages(deps(), { outputDir: dir, groupByAuthor: true }, () => undefined)
    expect(result).toMatchObject({ success: true, postCount: 450, total: 900, saved: 900, failed: 0 })
    const written = files(result.filePath!)
    expect(written).toHaveLength(900)
    expect(new Set(written.map((e) => readFileSync(join(e.parentPath, e.name), 'utf8'))).size).toBe(900)
    expect(readdirSync(result.filePath!, { withFileTypes: true }).filter((e) => e.isDirectory())).toHaveLength(3)
    expect(written[0].name.endsWith('.png')).toBe(true)
    expect(Math.abs(statSync(join(written[0].parentPath, written[0].name)).mtimeMs / 1000 - T0)).toBeLessThan(90 * 60 + 1)
    const csv = readFileSync(join(result.filePath!, '图片清单.csv'), 'utf8')
    expect(csv.trim().split('\r\n')).toHaveLength(901)
    expect(csv).toContain("'=cmd")
  })
  it('honours people and time range', async () => {
    const startTime = T0 - 600
    const expected = posts.filter((p) => p.username === 'u1' && p.createTime >= startTime)
    const result = await exportSnsImages(deps(), { outputDir: dir, usernames: ['u1'], startTime, endTime: T0 }, () => undefined)
    expect(result.saved).toBe(expected.length * 2)
  })
  it('falls back to the thumbnail and reports what is missing', async () => {
    const result = await exportSnsImages(deps({ downloadImage: async (url) => url === 'img-0-0' || url.endsWith('-3-0') ? { success: false, status: 404, error: 'HTTP 404' } : { success: true, data: Buffer.from(url), contentType: 'image/jpeg' } }), { outputDir: dir, usernames: ['u0'] }, () => undefined)
    expect(result).toMatchObject({ total: 300, saved: 299, thumbnails: 1, failed: 1 })
    expect(readFileSync(join(result.filePath!, '图片清单.csv'), 'utf8')).toContain('未导出：微信服务器已清理原图')
  })
  it('keeps matches, drops the rest and sets aside images it cannot judge', async () => {
    const ask = vi.fn(async (state: any) => {
      const url = state[1].image_url.url as string
      if (url.endsWith('-0-1')) throw new DecisionInputError('bad')
      return { match: { score: url.endsWith('-0') ? 0.8 : 0.2 } }
    })
    const result = await exportSnsImages(deps({ createClient: () => ({ ask, usedModels: ['m'], fallbackReason: '' }) }), { outputDir: dir, usernames: ['u0'], decision: { criterion: '猫', threshold: 0.5 } }, () => undefined)
    expect(result).toMatchObject({ total: 300, saved: 150, rejected: 149, undecided: 1, failed: 0 })
    expect(readdirSync(join(result.filePath!, '未判定'))).toHaveLength(1)
  })
  it('stops without success when the decision service is gone', async () => {
    const result = await exportSnsImages(deps({ createClient: () => ({ ask: async () => { throw new DecisionUnavailableError('不可用') }, usedModels: [], fallbackReason: '' }) }), { outputDir: dir, decision: { criterion: '猫', threshold: 0.5 } }, () => undefined)
    expect(result).toMatchObject({ success: false, saved: 0 })
    expect(result.error).toContain('不可用')
  })
  it('stops on request and handles an empty range', async () => {
    let seen = 0
    const stopped = await exportSnsImages(deps(), { outputDir: dir }, ({ current }) => { seen = current }, { shouldStop: () => seen >= 20 })
    expect(stopped.stopped).toBe(true)
    expect(stopped.saved).toBeLessThan(40)
    expect(await exportSnsImages(deps(), { outputDir: dir, startTime: T0 + 10 }, () => undefined)).toMatchObject({ success: true, total: 0 })
  })
  it('keeps images whose short names collide, and images that only have a thumbnail', async () => {
    const pair = ['18000000000000002925', '18000000000000000659'].map((id) => ({ ...posts[0], id, media: [{ url: `img-${id}`, thumb: '' }] }))
    const thumbOnly = { ...posts[0], id: 'x', media: [{ url: '', thumb: 't-only' }] }
    const result = await exportSnsImages(deps({ getTimeline: async () => ({ success: true, timeline: [...pair, thumbOnly] }) }), { outputDir: dir }, () => undefined)
    expect(result).toMatchObject({ total: 3, saved: 3, thumbnails: 1 })
    expect(files(result.filePath!)).toHaveLength(3)
  })
  it('retries only failures that can recover, and marks a local thumbnail', async () => {
    const calls: Record<string, number> = {}
    const three = ['a', 'b', 'c'].map((id) => ({ ...posts[0], id, media: [{ url: `img-${id}`, thumb: `img-${id}` }] }))
    const result = await exportSnsImages(deps({
      getTimeline: async () => ({ success: true, timeline: three }),
      downloadImage: async (url) => {
        calls[url] = (calls[url] || 0) + 1
        if (url === 'img-a') return { success: false, status: 404, error: 'HTTP 404' }
        if (url === 'img-b' && calls[url] < 2) return { success: false, error: '请求超时' }
        return { success: true, data: Buffer.from(url), contentType: 'image/jpeg', thumbnail: url === 'img-c' }
      },
    }), { outputDir: dir }, () => undefined)
    expect(calls).toEqual({ 'img-a': 1, 'img-b': 2, 'img-c': 1 })
    expect(result).toMatchObject({ total: 3, saved: 2, failed: 1, thumbnails: 1 })
  })
  it('leaves out covers of shared links, music and channels', async () => {
    const result = await exportSnsImages(deps({ isShareCard: (post) => post.type === 3, getTimeline: async () => ({ success: true, timeline: [{ ...posts[0], id: 'link', type: 3 }, { ...posts[1], id: 'photo', type: 1 }] }) }), { outputDir: dir }, () => undefined)
    expect(result).toMatchObject({ postCount: 2, total: 2, saved: 2 })
  })
  it('stops when the account changes', async () => {
    let calls = 0
    const result = await exportSnsImages(deps({ assertAccount: () => { if (++calls > 30) throw new Error('账号已切换') } }), { outputDir: dir }, () => undefined)
    expect(result.success).toBe(false)
    expect(result.saved).toBeLessThan(30)
  })
  it('honours a cancel that arrives while the list is written', async () => {
    let stop = false
    const result = await exportSnsImages(deps(), { outputDir: dir, usernames: ['u0'] }, () => undefined, { shouldStop: () => stop, recordCreatedFile: (file) => { if (file.endsWith('.csv')) stop = true } })
    expect(result.stopped).toBe(true)
  })
  it('makes safe folder names', () => {
    expect(safeFolderName('A/B:?')).toBe('A_B_')
    expect(safeFolderName('CON')).toBe('_CON')
    expect(safeFolderName('...')).toBe('_')
  })
})
