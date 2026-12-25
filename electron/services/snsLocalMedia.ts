/**
 * 微信自己保存的朋友圈图片副本。
 *
 * 微信 4.x 把看过的朋友圈图片放在 `<账号>/cache/<年-月>/Sns/Img/<前两位>/<其余>`，
 * 文件名是 `md5(动态ID_媒体ID_类型)`：类型 2 是原图（与 CDN 的 /0 逐字节一致），
 * 类型 1 是缩略图。CDN 会清理旧图并返回 404，此时这份副本是唯一来源。
 */
import { createHash } from 'crypto'
import { existsSync, readdirSync } from 'fs'
import { join } from 'path'

export type SnsCopy = 'full' | 'thumb'

/** 去掉域名、尺寸和鉴权参数：同一张图的 /0 与 /150、不同 CDN 域名都得到同一个键。 */
export function snsImageKey(url: string): string {
  const path = String(url || '').replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0]
  return /^\/mmsns\//i.test(path) ? path.replace(/\/\d+$/, '') : ''
}

/** 从动态 XML 中取出每张图片的媒体 ID。 */
export function snsMediaIds(postId: string, xml: string): Array<{ key: string; id: string }> {
  const found: Array<{ key: string; id: string }> = []
  if (!postId || !xml) return found
  for (const [, media] of xml.matchAll(/<media>([\s\S]*?)<\/media>/gi)) {
    const mediaId = media.match(/<id>\s*(\d+)\s*<\/id>/i)?.[1]
    if (!mediaId) continue
    // 实况照片自带的封面与视频不是这张图片。
    for (const [, url] of media.replace(/<livePhoto>[\s\S]*?<\/livePhoto>/gi, '').matchAll(/<(?:url|thumb)\b[^>]*>([^<]+)</gi)) {
      const key = snsImageKey(url.trim())
      if (key) found.push({ key, id: `${postId}_${mediaId}` })
    }
  }
  return found
}

export function snsCopyPath(accountDir: string, id: string, copy: SnsCopy): string | null {
  const name = createHash('md5').update(`${id}_${copy === 'full' ? 2 : 1}`).digest('hex')
  const root = join(accountDir, 'cache')
  let months: string[]
  try { months = readdirSync(root).filter((name) => /^\d{4}-\d{2}$/.test(name)).sort().reverse() } catch { return null }
  for (const month of months) {
    const file = join(root, month, 'Sns', 'Img', name.slice(0, 2), name.slice(2))
    if (existsSync(file)) return file
  }
  return null
}

export class SnsMediaIndex {
  private readonly ids = new Map<string, string>()
  constructor(private readonly limit = 20_000) {}

  remember(postId: string, xml: string): void {
    for (const { key, id } of snsMediaIds(postId, xml)) {
      this.ids.delete(key)
      this.ids.set(key, id)
    }
    while (this.ids.size > this.limit) this.ids.delete(this.ids.keys().next().value as string)
  }

  find(url: string): string | undefined {
    const key = snsImageKey(url)
    return key ? this.ids.get(key) : undefined
  }

  clear(): void { this.ids.clear() }
}
