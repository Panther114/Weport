import { describe, expect, it } from 'vitest'
import { isSnsVideoCoverUrl, isSnsVideoUrl, snsDownloadUrl } from './snsMediaUrl'

describe('朋友圈媒体地址', () => {
  const video = 'https://shzjwxsns.video.qq.com/102/20202/snsvideodownload?encfilekey=a&token=b'
  const cover = 'https://shzjwxsns.video.qq.com/102/20250/snsvideodownload?encfilekey=a&token=b'
  const thumb = 'https://vweixinthumb.tc.qq.com/150/20250/snsvideodownload?encfilekey=a'
  it('视频与封面按文件类型号区分', () => {
    expect([video, cover, thumb].map(isSnsVideoUrl)).toEqual([true, false, false])
    expect([video, cover, thumb].map(isSnsVideoCoverUrl)).toEqual([false, true, true])
    expect(isSnsVideoUrl('https://finder.video.qq.com/251/20302/stodownload?a=1')).toBe(true)
    expect(isSnsVideoUrl('https://a.b/c.mp4?x=1')).toBe(true)
  })
  it('分享链接和图片不是视频', () => {
    expect(isSnsVideoUrl('https://www.xiaohongshu.com/discovery/item/6b1?type=video')).toBe(false)
    expect(isSnsVideoUrl('https://shmmsns.qpic.cn/mmsns/abc/0')).toBe(false)
    expect(isSnsVideoUrl('')).toBe(false)
  })
  it('证书无效的封面域名换成有效域名，参数不变', () => {
    expect(snsDownloadUrl(thumb)).toBe('https://shzjwxsns.video.qq.com/150/20250/snsvideodownload?encfilekey=a')
    expect(snsDownloadUrl(video)).toBe(video)
  })
})
