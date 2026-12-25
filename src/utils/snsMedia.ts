import type { SnsMedia, SnsPost } from '../types/sns'
import { buildLinkCardData, snsMediaProtocolUrl } from './snsParse'
import { isSnsVideoUrl } from './snsMediaUrl'

/** 查看器里的一项；只描述去哪里取，画面由查看器自己解析。 */
export interface SnsPreviewItem {
  id: string
  isVideo: boolean
  url?: string
  key?: string
  live?: { url: string; key?: string }
  /** 已经是本地可显示地址时直接使用（评论表情）。 */
  src?: string
  /** 由调用方负责解密（聊天图片）：仍在读取，或已失败的原因。 */
  pending?: boolean
  error?: string
}

/** 朋友圈封面（类型 7）没有加密，带密钥反而解坏。 */
export const snsMediaKey = (postType: number | undefined, key?: string) => (postType === 7 ? undefined : key)

/** 链接类动态显示为卡片而不是图片网格；网格与查看器必须用同一条判断。 */
export function snsPostLayout(post: SnsPost) {
  const card = buildLinkCardData(post)
  const video = post.type === 15 || post.media.some((item) => isSnsVideoUrl(item.url))
  const showCard = Boolean(card) && !video && (post.type === 3 || post.type === 5 || post.media.length <= 1)
  return { card: showCard ? card : null, showGrid: post.media.length > 0 && !showCard }
}

export const snsPreviewId = (postId: string, mediaIndex: number) => `${postId}:${mediaIndex}`

export function snsPreviewItems(posts: SnsPost[]): SnsPreviewItem[] {
  return posts.flatMap((post) => !snsPostLayout(post).showGrid ? [] : post.media.map((media: SnsMedia, index): SnsPreviewItem => ({
    id: snsPreviewId(post.id, index),
    isVideo: isSnsVideoUrl(media.url),
    url: media.url || media.thumb,
    key: snsMediaKey(post.type, media.key),
    live: media.livePhoto?.url ? { url: media.livePhoto.url, key: snsMediaKey(post.type, media.livePhoto.key || media.key) } : undefined,
  })))
}

export type SnsAsset =
  | { ok: true; src: string; isVideo: boolean; thumbnail: boolean }
  | { ok: false; gone: boolean }

/** 取得解密后的本地地址。绝不返回 CDN 原始链接：那是密文，显示出来是微信的占位图。 */
export async function loadSnsAsset(url: string, key?: string, retry = false): Promise<SnsAsset> {
  try {
    const r = await window.electronAPI.sns.proxyImage({ url, key, skipFailedCache: retry })
    if (r.success && r.videoPath) return { ok: true, src: snsMediaProtocolUrl(r.videoPath), isVideo: true, thumbnail: false }
    const src = r.success ? (r.cachePath ? snsMediaProtocolUrl(r.cachePath) : r.dataUrl) : ''
    if (src) return { ok: true, src, isVideo: false, thumbnail: r.thumbnail === true }
    return { ok: false, gone: r.status === 404 || r.status === 410 }
  } catch {
    return { ok: false, gone: false }
  }
}

/** 把已解析的媒体保存到用户的下载目录。 */
export async function saveSnsAsset(asset: { src: string; isVideo: boolean }): Promise<void> {
  const response = await fetch(asset.src)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const blob = await response.blob()
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `朋友圈_${Date.now()}.${asset.isVideo ? 'mp4' : (blob.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg')}`
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
