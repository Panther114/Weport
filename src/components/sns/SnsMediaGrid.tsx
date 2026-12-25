import { normalizeLocalMediaUrl } from '../../utils/mediaUrl'
import { memo, useEffect, useRef, useState } from 'react'
import { Download, Loader2, Play, RefreshCw } from 'lucide-react'
import type { SnsMedia } from '../../types/sns'
import { isSnsVideoUrl } from '../../utils/snsMediaUrl'
import { loadSnsAsset, saveSnsAsset, snsMediaKey } from '../../utils/snsMedia'
import { pushToast } from '../ui/ToastStack'

interface SnsMediaGridProps {
  mediaList: SnsMedia[]
  postType?: number
  onPreview: (mediaIndex: number) => void
}

const MediaItem = memo(({ media, postType, mediaIndex, onPreview }: { media: SnsMedia; postType?: number; mediaIndex: number; onPreview: (mediaIndex: number) => void }) => {
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [cover, setCover] = useState('')
  /** 没有封面图片时，用视频自己的第一帧作封面。 */
  const [clip, setClip] = useState('')
  const retryCount = useRef(0)
  const [retryKey, setRetryKey] = useState(0)

  const isVideo = isSnsVideoUrl(media.url)
  const isLive = !!media.livePhoto
  const key = snsMediaKey(postType, media.key)
  // 视频自带图片封面，只有几十 KB；整段视频等到打开时才下载。
  const coverUrl = media.thumb || media.url

  // CDN 的状态码只说明这一个文件，不能据此推断动态已被删除。
  const mediaFailed = (gone = false) => {
    if (gone) setError(isVideo ? '视频已失效' : '原图已失效')
    else if (retryCount.current < 2) {
      retryCount.current += 1
      setCover('')
      setClip('')
      setRetryKey((k) => k + 1)
    } else setError('加载失败')
  }

  const handleRetry = (e: React.MouseEvent) => {
    e.stopPropagation()
    retryCount.current = 0
    setError('')
    setRetryKey((k) => k + 1)
  }

  // 视口懒加载：接近可视区域才解密，长列表滚动时显著降低 CPU / 网络 / 内存占用。
  const containerRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const node = containerRef.current
    if (!node) return
    const observer = new IntersectionObserver((entries) => {
      if (!entries[0]?.isIntersecting) return
      setVisible(true)
      observer.disconnect()
    }, { rootMargin: '600px 0px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible) return
    let cancelled = false
    setLoading(true)
    setError('')
    void (async () => {
      // 网格只需要缩略图：dataUrl 已缩到 720px，比整张原图便宜得多。
      const r = await window.electronAPI.sns.proxyImage({ url: coverUrl, key, skipFailedCache: retryKey > 0 }).catch(() => null)
      if (cancelled) return
      if (r?.success && r.dataUrl) setCover(r.dataUrl)
      else if (isVideo) {
        const asset = await loadSnsAsset(media.url, key, retryKey > 0)
        if (cancelled) return
        if (asset.ok) setClip(asset.src)
        else mediaFailed(asset.gone)
      } else mediaFailed(r?.status === 404 || r?.status === 410)
      setLoading(false)
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, coverUrl, media, retryKey])

  const handleDownload = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (saving) return
    setSaving(true)
    try {
      const asset = await loadSnsAsset(media.url || media.thumb, key, true)
      if (!asset.ok) throw new Error(asset.gone ? '微信服务器已清理原图' : '请检查网络后重试')
      await saveSnsAsset(asset)
      pushToast('ok', asset.thumbnail ? '原图已失效，已保存缩略图' : '已保存到下载文件夹')
    } catch (failure) {
      pushToast('err', '保存失败', failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSaving(false)
    }
  }

  if (error) {
    return (
      <button type="button" className="sns-media-item failed-media" onClick={handleRetry} title="重新加载">
        <span className="failed-placeholder">
          <RefreshCw size={16} />
          <span>{error}</span>
          <span>点击重试</span>
        </span>
      </button>
    )
  }

  return (
    <div ref={containerRef} className="sns-media-item">
      <button type="button" className="sns-media-open" aria-label={isVideo ? '播放视频' : '查看大图'} onClick={(e) => { e.stopPropagation(); onPreview(mediaIndex) }}>
        {cover && (
          <img
            src={normalizeLocalMediaUrl(cover)}
            className="media-image"
            loading="lazy"
            // 异步解码：放在渲染关键路径上会直接变成切页/滚动时的掉帧。
            decoding="async"
            onError={() => mediaFailed()}
            alt=""
          />
        )}
        {!cover && clip && <video src={`${normalizeLocalMediaUrl(clip)}#t=0.1`} className="media-image" preload="metadata" muted playsInline aria-hidden="true" />}
        {!cover && !visible && <span className="media-skeleton" />}
        {visible && loading && !cover && !clip && <span className="media-decrypting-mask"><Loader2 className="spin" size={18} /></span>}
        {isVideo && <span className="media-badge video"><Play size={18} fill="currentColor" /></span>}
        {isLive && !isVideo && <span className="media-badge live">实况</span>}
      </button>
      <button type="button" className="media-download-btn" onClick={(e) => void handleDownload(e)} disabled={saving} title="保存原图" aria-label="保存">
        {saving ? <Loader2 className="spin" size={14} /> : <Download size={14} />}
      </button>
    </div>
  )
})

export const SnsMediaGrid = memo(function SnsMediaGrid({ mediaList, postType, onPreview }: SnsMediaGridProps) {
  if (!mediaList?.length) return null
  const count = mediaList.length
  const gridClass = count <= 4 ? `grid-${count}` : count <= 6 ? 'grid-6' : 'grid-9'
  return (
    <div className={`sns-media-grid ${gridClass}`}>
      {mediaList.map((media, idx) => (
        <MediaItem key={idx + ':' + media.url + ':' + media.thumb} media={media} postType={postType} onPreview={onPreview} mediaIndex={idx} />
      ))}
    </div>
  )
})
