import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

let root = ''
vi.mock('electron', () => ({ app: { getPath: () => root } }))
vi.mock('./config', () => ({
  ConfigService: class {
    get(key: string) { return key === 'dbPath' ? root : '' }
    getMyWxidCleaned() { return 'wxid_fixture' }
    getAccountDir() { return root }
  },
}))
vi.mock('./wcdbService', () => ({ wcdbService: {} }))
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

it('exports the original video when WeChat has downloaded it, and plays the compressed one', async () => {
  root = mkdtempSync(join(tmpdir(), 'weport-video-'))
  mkdirSync(join(root, 'db_storage'))
  const dir = join(root, 'msg', 'video', '2026-12'); mkdirSync(dir, { recursive: true })
  const both = 'a'.repeat(32), compressedOnly = 'b'.repeat(32)
  for (const name of [`${both}.mp4`, `${both}_raw.mp4`, `${compressedOnly}.mp4`]) writeFileSync(join(dir, name), name)
  const { videoService } = await import('./videoService')
  const file = async (md5: string, preferOriginal: boolean) =>
    basename((await videoService.getVideoInfo(md5, { includePoster: false, preferOriginal })).videoUrl || '')
  expect(await file(both, false)).toBe(`${both}.mp4`)
  expect(await file(both, true)).toBe(`${both}_raw.mp4`)
  expect(await file(compressedOnly, true)).toBe(`${compressedOnly}.mp4`)
})
