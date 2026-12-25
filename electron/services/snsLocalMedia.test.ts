import { createHash } from 'crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { snsCopyPath, snsImageKey, SnsMediaIndex } from './snsLocalMedia'

const xml = `<mediaList><media><id>150</id><type>2</type><thumb type="1">http://shmmsns.qpic.cn/mmsns/AAA/150</thumb><url token="t">http://shmmsns.qpic.cn/mmsns/AAA/0</url>
<livePhoto><url>http://shmmsns.qpic.cn/mmsns/LIVE/0</url></livePhoto></media><media><id>151</id><url>http://mmsns.qpic.cn/mmsns/BBB/0</url></media></mediaList>`

describe('local copies of moments images', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sns-local-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('ignores host, size and token, and only accepts moments images', () => {
    expect(snsImageKey('https://szmmsns.qpic.cn/mmsns/AAA/0?token=x&idx=1')).toBe(snsImageKey('http://shmmsns.qpic.cn/mmsns/AAA/150'))
    expect(snsImageKey('https://mp.weixin.qq.com/s/abc')).toBe('')
    expect(snsImageKey('')).toBe('')
  })
  it('maps each image to its own media id', () => {
    const index = new SnsMediaIndex()
    index.remember('9', xml)
    expect(index.find('https://szmmsns.qpic.cn/mmsns/AAA/0?token=new')).toBe('9_150')
    expect(index.find('https://mmsns.qpic.cn/mmsns/BBB/0')).toBe('9_151')
    expect(index.find('https://shmmsns.qpic.cn/mmsns/LIVE/0')).toBeUndefined()
  })
  it('stays within its limit', () => {
    const index = new SnsMediaIndex(1)
    index.remember('9', xml)
    expect(index.find('https://x/mmsns/AAA/0')).toBeUndefined()
    expect(index.find('https://x/mmsns/BBB/0')).toBe('9_151')
  })
  it('finds the full image and the thumbnail in any month', () => {
    const put = (month: string, kind: number) => {
      const name = createHash('md5').update(`9_150_${kind}`).digest('hex')
      const folder = join(dir, 'cache', month, 'Sns', 'Img', name.slice(0, 2))
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, name.slice(2)), 'x')
      return join(folder, name.slice(2))
    }
    const thumb = put('2026-12', 1)
    expect(snsCopyPath(dir, '9_150', 'full')).toBeNull()
    expect(snsCopyPath(dir, '9_150', 'full')).toBeNull()
    expect(snsCopyPath(dir, '9_150', 'thumb')).toBe(thumb)
    const full = put('2026-10', 2)
    expect(snsCopyPath(dir, '9_150', 'full')).toBe(full)
    expect(snsCopyPath(join(dir, 'missing'), '9_150', 'full')).toBeNull()
  })
})
