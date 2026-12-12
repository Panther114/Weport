import { useEffect, useRef, useState } from 'react'
import { CalendarRange, Download, FolderOpen, Square } from 'lucide-react'
import { WorkspaceDialog } from '../ui/WorkspaceDialog'

export type SnsExportFormat = 'json' | 'html' | 'arkmejson' | 'markdown'

interface SnsExportDialogProps {
  open: boolean
  usernames?: string[]
  keyword?: string
  onClose: () => void
  onDone: (summary: string) => void
}

type DatePreset = 'all' | 'month' | 'year' | 'custom'

const FORMAT_OPTIONS: Array<{ value: SnsExportFormat; label: string }> = [
  { value: 'json', label: 'JSON' },
  { value: 'html', label: 'HTML' },
  { value: 'arkmejson', label: 'ARKME JSON' },
  { value: 'markdown', label: 'Markdown' },
]

const toDayStart = (d: Date) => {
  const x = new Date(d)
  x.setHours(0, 0, 0, 0)
  return Math.floor(x.getTime() / 1000)
}

const toDayEnd = (d: Date) => {
  const x = new Date(d)
  x.setHours(23, 59, 59, 999)
  return Math.floor(x.getTime() / 1000)
}

export const SnsExportDialog: React.FC<SnsExportDialogProps> = ({ open, usernames, keyword, onClose, onDone }) => {
  const [format, setFormat] = useState<SnsExportFormat>('json')
  const [preset, setPreset] = useState<DatePreset>('all')
  const [customStart, setCustomStart] = useState('')
  const [customEnd, setCustomEnd] = useState('')
  const [exportMedia, setExportMedia] = useState(false)
  const [exportImages, setExportImages] = useState(true)
  const [exportLivePhotos, setExportLivePhotos] = useState(true)
  const [exportVideos, setExportVideos] = useState(true)
  const [outputDir, setOutputDir] = useState('')
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<{ current: number; total: number; status: string } | null>(null)
  const [result, setResult] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const mediaEdited = useRef(false)
  const taskIdRef = useRef(`sns-export-${Date.now()}`)

  useEffect(() => {
    if (!open) return
    setRunning(false)
    setProgress(null)
    setResult(null)
    setError(null)
    let active = true
    mediaEdited.current = false
    taskIdRef.current = `sns-export-${Date.now()}`
    void window.electronAPI.sns
      .getExportStatsFast()
      .then((r) => {
        if (active && !mediaEdited.current && r.success && r.data) {
          setExportMedia(r.data.totalPosts > 2000)
        }
      })
      .catch(() => undefined)
    return () => { active = false }
  }, [open])

  const resolveRange = (): { start?: number; end?: number } => {
    const now = new Date()
    if (preset === 'month') {
      const start = new Date(now)
      start.setDate(start.getDate() - 30)
      return { start: toDayStart(start), end: toDayEnd(now) }
    }
    if (preset === 'year') {
      const start = new Date(now)
      start.setFullYear(start.getFullYear() - 1)
      return { start: toDayStart(start), end: toDayEnd(now) }
    }
    if (preset === 'custom') {
      const s = customStart ? toDayStart(new Date(customStart + 'T00:00:00')) : undefined
      const e = customEnd ? toDayEnd(new Date(customEnd + 'T00:00:00')) : undefined
      return { start: s, end: e }
    }
    return {}
  }

  const pickDir = async () => {
    try {
      const res = await window.electronAPI.sns.selectExportDir()
      if (!res.canceled && res.filePath) {
        setOutputDir(res.filePath)
        setError(null)
      }
    } catch (failure) {
      setError(String(failure))
    }
  }

  const startExport = async () => {
    if (!outputDir.trim() || running) return
    const range = resolveRange()
    if (preset === 'custom' && (!range.start || !range.end)) {
      setError('请选择完整的自定义时间范围')
      return
    }
    if (range.start !== undefined && range.end !== undefined && range.start > range.end) {
      setError('开始日期不能晚于结束日期')
      return
    }
    setRunning(true)
    setError(null)
    setResult(null)
    setProgress({ current: 0, total: 0, status: '准备中…' })

    const off = window.electronAPI.sns.onExportProgress((p) => {
      setProgress(p)
    })

    try {
      const r = await window.electronAPI.sns.exportTimeline({
        taskId: taskIdRef.current,
        outputDir: outputDir.trim(),
        format,
        usernames,
        keyword,
        exportMedia,
        exportImages,
        exportLivePhotos,
        exportVideos,
        ...range,
      })
      if (r.success) {
        const dir = r.filePath || outputDir
        const count = r.postCount ?? 0
        const mediaCount = r.mediaCount ?? 0
        onDone(`已导出 ${count} 条动态${mediaCount > 0 ? `、${mediaCount} 个媒体` : ''}`)
        setOutputDir(dir)
        setResult(`${dir}\n${count} 条动态${mediaCount > 0 ? `，${mediaCount} 个媒体` : ''}`)
      } else {
        setError(r.error || '导出失败')
      }
    } catch (failure) {
      setError(String(failure))
    } finally {
      off()
      setRunning(false)
    }
  }

  if (!open) return null

  const actions = result ? (
    <button type="button" className="primary-btn" onClick={() => void window.electronAPI.shell.openPath(outputDir)}>
      <FolderOpen size={14} />打开导出目录
    </button>
  ) : running ? (
    <button type="button" className="danger-btn" onClick={() => {
      void window.electronAPI.export.cancelTask(taskIdRef.current).catch(failure => setError(String(failure)))
    }}>
      <Square size={13} fill="currentColor" />取消导出
    </button>
  ) : (
    <>
      <button type="button" className="ghost-btn" onClick={onClose}>关闭</button>
      <button type="button" className="primary-btn" disabled={!outputDir.trim()} onClick={() => void startExport()}>开始导出</button>
    </>
  )

  return (
    <WorkspaceDialog title="导出朋友圈" icon={<Download size={16} />} onClose={onClose}
      closeDisabled={running} actions={actions}>
      {result ? (
        <p className="ui-help sns-export-result" role="status">{result}</p>
      ) : (
        <>
          {(Boolean(usernames?.length) || keyword) && (
            <p className="ui-help">
              {usernames?.length ? '仅导出当前筛选的 ' + usernames.length + ' 位发布者' : null}
              {usernames?.length && keyword ? ' · ' : null}
              {keyword ? '关键词：' + keyword : null}
            </p>
          )}
          <div className="ui-field" role="group" aria-label="格式">
            <span>格式</span>
            <div className="ui-segmented">
              {FORMAT_OPTIONS.map(({ value, label }) => (
                <button key={value} type="button" disabled={running} aria-pressed={format === value} onClick={() => setFormat(value)}>{label}</button>
              ))}
            </div>
          </div>
          <div className="ui-field" role="group" aria-label="时间范围">
            <span><CalendarRange size={13} /> 时间范围</span>
            <div className="ui-segmented">
              {([
                ['all', '全部时间'],
                ['month', '最近 30 天'],
                ['year', '最近一年'],
                ['custom', '自定义'],
              ] as const).map(([value, label]) => (
                <button key={value} type="button" disabled={running} aria-pressed={preset === value} onClick={() => { setPreset(value); setError(null) }}>{label}</button>
              ))}
            </div>
            {preset === 'custom' && (
              <div className="export-date-fields">
                <label className="ui-field">开始日期
                  <input className="ui-input" type="date" max={customEnd || undefined} disabled={running} value={customStart} onChange={event => { setCustomStart(event.target.value); setError(null) }} />
                </label>
                <label className="ui-field">结束日期
                  <input className="ui-input" type="date" min={customStart || undefined} disabled={running} value={customEnd} onChange={event => { setCustomEnd(event.target.value); setError(null) }} />
                </label>
              </div>
            )}
          </div>
          <div className="ui-field">
            <label className="check-row">
              <input type="checkbox" disabled={running} checked={exportMedia} onChange={event => {
                mediaEdited.current = true
                setExportMedia(event.target.checked)
              }} />
              导出媒体文件
            </label>
            {exportMedia && <div className="ui-segmented" role="group" aria-label="媒体类型">
              {([
                ['图片', exportImages, setExportImages],
                ['实况照片', exportLivePhotos, setExportLivePhotos],
                ['视频', exportVideos, setExportVideos],
              ] as const).map(([label, checked, set]) => (
                <button key={label} type="button" disabled={running} aria-pressed={checked} onClick={() => set(!checked)}>{label}</button>
              ))}
            </div>}
          </div>
          <div className="ui-field">
            <label htmlFor="sns-export-path">输出目录</label>
            <div className="path-row">
              <input id="sns-export-path" className="path-input ui-input" value={outputDir} placeholder="选择导出目录…" readOnly disabled={running} />
              <button type="button" className="ghost-btn" disabled={running} onClick={() => void pickDir()}><FolderOpen size={14} />浏览…</button>
            </div>
          </div>
          {running && progress && (
            <div className="ui-field" role="status">
              <div className="progress-track">
                <div className="progress-fill" style={{ width: progress.total > 0 ? Math.min(100, progress.current / progress.total * 100) + '%' : '8%' }} />
              </div>
              <span>{progress.status} {progress.total > 0 ? '(' + progress.current + '/' + progress.total + ')' : ''}</span>
            </div>
          )}
          {error && <p className="wp-error" role="alert">{error}</p>}
        </>
      )}
    </WorkspaceDialog>
  )
}
