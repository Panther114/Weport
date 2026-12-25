import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SnsPost } from '../types/sns'
import { loadSnsAsset, snsPreviewItems } from './snsMedia'

const post = (id: string, type: number, media: SnsPost['media']): SnsPost => ({ id, type, media, username: 'u', nickname: 'n', createTime: 1, contentDesc: '', likes: [], comments: [] })
const stub = (proxyImage: () => Promise<unknown>) => vi.stubGlobal('window', { electronAPI: { sns: { proxyImage } } })

describe('moments viewer media', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('lists each photo once and never offers a raw link as a picture', () => {
    const items = snsPreviewItems([post('a', 1, [{ url: 'https://x/mmsns/A/0', thumb: 'https://x/mmsns/A/0', key: '7' }]), post('b', 7, [{ url: 'https://x/mmsns/B/0', thumb: '', key: '8' }])])
    expect(items.map(({ id, key, src }) => ({ id, key, src }))).toEqual([{ id: 'a:0', key: '7', src: undefined }, { id: 'b:0', key: undefined, src: undefined }])
  })
  it('reports a failure instead of falling back to the encrypted address', async () => {
    stub(async () => ({ success: false, status: 404 }))
    expect(await loadSnsAsset('https://x/mmsns/A/0')).toEqual({ ok: false, gone: true })
    stub(async () => { throw new Error('closed') })
    expect(await loadSnsAsset('https://x/mmsns/A/0')).toEqual({ ok: false, gone: false })
  })
  it('marks pictures that only survive as thumbnails', async () => {
    stub(async () => ({ success: true, dataUrl: 'data:image/jpeg;base64,AA==', thumbnail: true }))
    expect(await loadSnsAsset('https://x/mmsns/A/0')).toMatchObject({ ok: true, thumbnail: true, isVideo: false })
  })
})
