import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, describe, expect, it } from 'vitest'
import { localMediaRange } from './localMediaRange'

const root = mkdtempSync(join(tmpdir(), 'weport-range-'))
const video = join(root, 'a.mp4')
writeFileSync(video, '0123456789')
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('localMediaRange', () => {
  it('serves the requested part of a video', async () => {
    const response = localMediaRange('bytes=2-4', video)!
    expect([response.status, response.headers.get('content-range'), await response.text()]).toEqual([206, 'bytes 2-4/10', '234'])
    expect(await localMediaRange('bytes=7-', video)!.text()).toBe('789')
    expect(await localMediaRange('bytes=-2', video)!.text()).toBe('89')
  })
  it('rejects ranges past the end and leaves other requests alone', () => {
    expect(localMediaRange('bytes=10-', video)!.status).toBe(416)
    expect(localMediaRange(null, video)).toBeNull()
    expect(localMediaRange('bytes=0-', join(root, 'a.jpg'))).toBeNull()
  })
})
