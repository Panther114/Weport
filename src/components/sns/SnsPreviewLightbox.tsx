import { normalizeLocalMediaUrl } from '../../utils/mediaUrl'
import { useEscape } from '../../utils/useEscape'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, CirclePlay, Download, ImageOff, Loader2, Maximize2, RefreshCw, X, ZoomIn, ZoomOut } from 'lucide-react'
import { loadSnsAsset, saveSnsAsset, type SnsAsset, type SnsPreviewItem } from '../../utils/snsMedia'
import { pushToast } from '../ui/ToastStack'
import './lightbox.css'

interface SnsPreviewLightboxProps {
  items: SnsPreviewItem[]
  index: number
  onClose: () => void
  onNavigate: (index: number) => void
  /** 已看到最后几张：列表仍有更多动态时继续读取。 */
  onNearEnd?: () => void
}

const MIN_ZOOM = 1
const MAX_ZOOM = 6

/**
 * 图片查看器。
 *
 * 缩放以鼠标位置为锚点：滚轮转到哪里，那里就停在光标下（而不是把图片绕中心
 * 放大后把目标顶出屏幕）。实现方式是 `transform-origin: 0 0` +
 * `translate(tx,ty) scale(s)` —— 元素左上角不随缩放移动，于是由当前 rect 反推
 * 未变换的布局原点，就能解出让光标下的像素保持不动的平移量。
 */
export const SnsPreviewLightbox: React.FC<SnsPreviewLightboxProps> = ({ items, index, onClose, onNavigate, onNearEnd }) => {
  const item = items[index]
  const [asset, setAsset] = useState<{ id: string; value: SnsAsset } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [live, setLive] = useState<{ id: string; src: string; muted: boolean; width?: number; height?: number } | 'loading' | null>(null)
  const [saving, setSaving] = useState(false)
  const [zoom, setZoom] = useState(MIN_ZOOM)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [videoError, setVideoError] = useState(false)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  // 事件回调用 ref 读最新值，避免每帧重建非被动监听器。
  const stateRef = useRef({ zoom, offset })
  stateRef.current = { zoom, offset }
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)
  /** 这次按下之后是否真的拖动过：拖完松手产生的 click 不能当成"点空白关闭"。 */
  const draggedRef = useRef(false)
  const shownIdRef = useRef(item?.id)
  shownIdRef.current = item?.id
  const autoPlayedRef = useRef('')

  useEffect(() => {
    setZoom(MIN_ZOOM)
    setOffset({ x: 0, y: 0 })
    setVideoError(false)
    setLive(null)
  }, [item?.id])

  // 每一项都在这里解密后才显示。网格没有滚到的图片此前会拿到 CDN 密文链接，
  // 微信服务器回的是一张“暂时无法查看”的占位图。
  useEffect(() => {
    if (!item?.url || item.src) return
    let active = true
    setAsset((current) => (current?.id === item.id && current.value.ok ? current : null))
    void loadSnsAsset(item.url, item.key, attempt > 0).then((value) => {
      if (!active) return
      setAsset({ id: item.id, value })
      // 相邻两张提前取好，翻页时不必等待；视频体积大，不预取。
      for (const next of [items[index + 1], items[index - 1]]) {
        if (next?.url && !next.isVideo && !next.src) void loadSnsAsset(next.url, next.key)
      }
    })
    return () => { active = false }
    // items 随列表增长会换引用，同一张图不需要重取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id, attempt])

  useEffect(() => {
    if (index >= items.length - 3) onNearEnd?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, items.length])

  const resolved: SnsAsset | null = item?.src ? { ok: true, src: item.src, isVideo: false, thumbnail: false } : item?.error ? { ok: false, gone: false } : asset?.id === item?.id ? asset?.value ?? null : null
  const activeLive = live && live !== 'loading' && live.id === item?.id ? live : null
  const liveSrc = activeLive?.src || ''
  const isVideo = Boolean(item?.isVideo) || Boolean(liveSrc)
  const videoSrc = liveSrc || (resolved?.ok ? resolved.src : '')
  const go = useCallback((delta: number) => {
    const next = index + delta
    if (next >= 0 && next < items.length) onNavigate(next)
  }, [index, items.length, onNavigate])

  /** 打开实况时静音播放一次，随后停在照片上；手动播放带声音。 */
  const playLive = async (byUser: boolean) => {
    if (!item?.live || live === 'loading') return
    const { id } = item
    setLive('loading')
    const clip = await loadSnsAsset(item.live.url, item.live.key, byUser)
    if (shownIdRef.current !== id) return
    if (!clip.ok) {
      setLive(null)
      if (byUser) pushToast('err', '实况照片无法播放', clip.gone ? '微信服务器已清理这段视频' : '请检查网络后重试')
      return
    }
    setZoom(MIN_ZOOM)
    setOffset({ x: 0, y: 0 })
    // 视频分辨率低于照片：沿用照片的显示尺寸，切换时画面不跳动。
    setLive({ id, src: clip.src, muted: !byUser, width: imgRef.current?.offsetWidth, height: imgRef.current?.offsetHeight })
  }

  const photoReady = (id: string) => {
    if (!item?.live || autoPlayedRef.current === id) return
    autoPlayedRef.current = id
    void playLive(false)
  }

  const zoomTo = useCallback((nextZoom: number, clientX: number, clientY: number) => {
    const img = imgRef.current
    if (!img) return
    const { zoom: current, offset: currentOffset } = stateRef.current
    const target = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, nextZoom))
    if (target === current) return
    if (target === MIN_ZOOM) {
      setZoom(MIN_ZOOM)
      setOffset({ x: 0, y: 0 })
      return
    }
    const rect = img.getBoundingClientRect()
    // rect 含当前变换：origin 在 0 0，所以布局原点 = rect 左上角 - 当前平移。
    const layoutLeft = rect.left - currentOffset.x
    const layoutTop = rect.top - currentOffset.y
    const px = (clientX - layoutLeft - currentOffset.x) / current
    const py = (clientY - layoutTop - currentOffset.y) / current
    setZoom(target)
    setOffset({ x: clientX - layoutLeft - target * px, y: clientY - layoutTop - target * py })
  }, [])

  // 滚轮缩放必须是非被动监听器才能 preventDefault（React 在根节点上按被动注册
  // wheel，onWheel 里阻止不了页面滚动）。
  useEffect(() => {
    const body = bodyRef.current
    if (!body || isVideo) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const factor = Math.exp(-e.deltaY * 0.0015)
      zoomTo(stateRef.current.zoom * factor, e.clientX, e.clientY)
    }
    body.addEventListener('wheel', onWheel, { passive: false })
    return () => body.removeEventListener('wheel', onWheel)
  }, [isVideo, zoomTo])

  useEscape(onClose)
  const handleKey = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') go(-1)
      if (e.key === 'ArrowRight') go(1)
      if (e.key === '0') {
        setZoom(MIN_ZOOM)
        setOffset({ x: 0, y: 0 })
      }
    },
    [go],
  )

  useEffect(() => {
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [handleKey])

  const handleDownload = async () => {
    if (!resolved?.ok || saving) return
    setSaving(true)
    try {
      await saveSnsAsset(liveSrc ? { src: liveSrc, isVideo: true } : resolved)
      pushToast('ok', !liveSrc && resolved.thumbnail ? '原图已失效，已保存缩略图' : '已保存到下载文件夹')
    } catch (error) {
      pushToast('err', '保存失败', error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    draggedRef.current = false
    if (isVideo || stateRef.current.zoom <= MIN_ZOOM) return
    dragRef.current = { x: e.clientX, y: e.clientY, ox: stateRef.current.offset.x, oy: stateRef.current.offset.y }
    setDragging(true)
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag) return
    if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 4) draggedRef.current = true
    setOffset({ x: drag.ox + (e.clientX - drag.x), y: drag.oy + (e.clientY - drag.y) })
  }

  function endDrag() {
    dragRef.current = null
    setDragging(false)
  }

  return createPortal(
    // 点击空白（含图片外的整个查看区）关闭：原来只有最外层遮罩可关，而
    // `.lightbox-body` 撑满整屏并吞掉了冒泡，等于点哪里都不关。
    <div className="wp-overlay lightbox" onClick={(e) => { e.stopPropagation(); onClose() }}>
      <div className="lightbox-toolbar" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-count">
          {index + 1} / {items.length}
          {resolved?.ok && resolved.thumbnail && <span className="lightbox-zoom-tag">原图已失效，当前为缩略图</span>}
          {zoom > MIN_ZOOM && <span className="lightbox-zoom-tag">{Math.round(zoom * 100)}%</span>}
        </div>
        <div className="lightbox-actions">
          {item?.live && (
            <button type="button" className="lightbox-live" aria-pressed={!!liveSrc} disabled={live === 'loading' || !resolved?.ok} title={liveSrc ? '返回照片' : '播放实况'} onClick={() => liveSrc ? setLive(null) : void playLive(true)}>
              {live === 'loading' ? <Loader2 size={14} className="spin" /> : <CirclePlay size={14} />}实况
            </button>
          )}
          {!isVideo && (
            <>
              <button
                className="icon-btn-ghost"
                title="缩小（滚轮向下）"
                onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z - 0.5))}
              >
                <ZoomOut size={16} />
              </button>
              <button
                className="icon-btn-ghost"
                title="放大（滚轮向上）"
                onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z + 0.5))}
              >
                <ZoomIn size={16} />
              </button>
              <button
                className="icon-btn-ghost"
                title="适应窗口（0）"
                onClick={() => {
                  setZoom(MIN_ZOOM)
                  setOffset({ x: 0, y: 0 })
                }}
              >
                <Maximize2 size={16} />
              </button>
            </>
          )}
          <button className="icon-btn-ghost" title="保存" disabled={!resolved?.ok || saving} onClick={() => void handleDownload()}>
            {saving ? <Loader2 size={16} className="spin" /> : <Download size={16} />}
          </button>
          <button className="icon-btn-ghost" title="关闭（Esc）" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
      </div>

      <div
        className="lightbox-body"
        ref={bodyRef}
        data-zoomed={zoom > MIN_ZOOM}
        data-dragging={dragging}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        // 点在图片/视频（含视频控制条）上、或拖动放大图之后松手，都不是"点空白关闭"。
        onClick={(e) => {
          if (draggedRef.current || e.target !== e.currentTarget) e.stopPropagation()
          draggedRef.current = false
        }}
        onDoubleClick={() => {
          if (isVideo) return
          if (zoom > MIN_ZOOM) {
            setZoom(MIN_ZOOM)
            setOffset({ x: 0, y: 0 })
          } else {
            setZoom(2)
          }
        }}
      >
        {!resolved ? (
          <div className="lightbox-state" role="status"><Loader2 size={22} className="spin" />{isVideo ? '正在加载视频…' : '正在加载图片…'}</div>
        ) : !resolved.ok ? (
          <div className="lightbox-state" role="alert" onClick={(e) => e.stopPropagation()}>
            <ImageOff size={26} />
            <strong>{isVideo ? '视频无法加载' : '图片无法加载'}</strong>
            <span>{item.error ? item.error : resolved.gone ? '微信服务器已清理原文件，本机微信也没有保存。' : '请检查网络连接后重试。'}</span>
            {item.url && <button type="button" className="ghost-btn" onClick={() => setAttempt((n) => n + 1)}><RefreshCw size={14} />重试</button>}
          </div>
        ) : isVideo ? (
          videoError ? (
            <div className="lightbox-error">视频无法播放</div>
          ) : (
            <video
              key={videoSrc}
              src={normalizeLocalMediaUrl(videoSrc)}
              className="lightbox-media"
              style={activeLive ? { width: activeLive.width, height: activeLive.height } : undefined}
              controls={!activeLive}
              autoPlay
              muted={activeLive?.muted}
              playsInline
              onEnded={() => { if (activeLive) setLive(null) }}
              onError={() => {
                if (!activeLive) return setVideoError(true)
                setLive(null)
                if (!activeLive.muted) pushToast('err', '实况照片无法播放')
              }}
            />
          )
        ) : (
          <img
            key={item.id}
            ref={imgRef}
            src={normalizeLocalMediaUrl(resolved.src)}
            alt=""
            className="lightbox-media"
            draggable={false}
            onLoad={() => photoReady(item.id)}
            // 大图预览是最重的一张图，异步解码尤其重要。
            decoding="async"
            style={{
              transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
              transformOrigin: '0 0',
              transition: dragging ? 'none' : 'transform 0.14s ease-out',
            }}
          />
        )}
      </div>

      {items.length > 1 && (
        <>
          <button type="button" className="lightbox-nav prev" aria-label="上一张" title="上一张（←）" disabled={index <= 0} onClick={(e) => { e.stopPropagation(); go(-1) }}>
            <ChevronLeft size={22} />
          </button>
          <button type="button" className="lightbox-nav next" aria-label="下一张" title="下一张（→）" disabled={index >= items.length - 1} onClick={(e) => { e.stopPropagation(); go(1) }}>
            <ChevronRight size={22} />
          </button>
        </>
      )}
    </div>,
    document.body,
  )
}
