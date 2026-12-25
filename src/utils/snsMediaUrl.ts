/**
 * 朋友圈媒体地址的分类与下载地址。主进程与界面共用同一份判断。
 *
 * 视频与它的封面都走 `/snsvideodownload`，只能靠路径里的文件类型号区分：
 * 20202 是视频，20250 是封面图片。
 */
const parts = (url?: string) => {
  const [, host = '', path = ''] = String(url || '').match(/^(?:https?:)?\/\/([^/?#]+)([^?#]*)/i) || []
  return { host: host.toLowerCase(), path: path.toLowerCase() }
}

/** 视频或实况自带的封面图片。 */
export function isSnsVideoCoverUrl(url?: string): boolean {
  const { host, path } = parts(url)
  return host.startsWith('vweixinthumb') || (path.endsWith('/snsvideodownload') && path.includes('/20250/'))
}

/** 只看域名与路径：分享链接的参数里也常带有 video 字样。 */
export function isSnsVideoUrl(url?: string): boolean {
  if (!url || isSnsVideoCoverUrl(url)) return false
  const { host, path } = parts(url)
  return path.endsWith('/snsvideodownload') || path.endsWith('.mp4')
    || (host === 'finder.video.qq.com' && path.endsWith('/20302/stodownload'))
}

/**
 * 实际请求的地址。`vweixinthumb.tc.qq.com` 的 HTTPS 证书不包含它自己的域名，
 * 校验必然失败；同一文件在 `shzjwxsns.video.qq.com` 上以有效证书提供。
 */
export function snsDownloadUrl(url: string): string {
  return url.replace(/^http:/i, 'https:').replace(/^https:\/\/vweixinthumb\.tc\.qq\.com(?=\/)/i, 'https://shzjwxsns.video.qq.com')
}
