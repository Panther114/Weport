import { useEffect, useRef, useState } from 'react'
import { Download, FolderOpen, Square } from 'lucide-react'
import type { SnsImageExportResult } from '../../../electron/services/snsImageExport'
import { translateNow } from '../../i18n/runtime'
import { useLiveTask } from '../../hooks/useLiveTask'
import { LIVE_TASK, liveTask } from '../../utils/liveTask'
import '../decision/decision.css'
import { DecisionNotice, STRICTNESS, useDecisionStatus } from '../decision/DecisionService'
import { MultiPicker, type MultiPickerItem } from '../ui/MultiPicker'
import { WorkspaceDialog } from '../ui/WorkspaceDialog'

export type SnsExportFormat = 'json' | 'html' | 'arkmejson' | 'markdown'

interface SnsExportDialogProps {
  open: boolean
  /** 可选的发布者（图片导出）。 */
  authors: MultiPickerItem[]
  authorsLoading: boolean
  usernames?: string[]
  keyword?: string
  onClose: () => void
  onDone: (summary: string) => void
}

type DatePreset = 'all' | 'month' | 'year' | 'custom'

/** 用户已看过并点了「再次导出」的那次结果；主进程快照会再次送来同一次终态。 */
let dismissedResultAt = 0

const IMAGE_PRESETS = ['有人物的照片', '多人合影', '自然风景', '食物与餐厅', '宠物或动物', '截图或文字图片']

function ImageExportResult({ result }: { result: SnsImageExportResult }) {
  const lines: Array<[string, number]> = [
    ['已保存', result.saved], ['其中为缩略图', result.thumbnails], ['不符合描述', result.rejected],
    ['无法判断，已单独存放', result.undecided], ['未能保存', result.failed],
  ]
  return (
    <div className="sns-image-result" role="status">
      {result.total === 0 ? <p className="ui-help">所选范围内没有图片，请调整发布者或时间。</p> : <>
        <dl>
          <div><dt>范围内图片</dt><dd>{result.total.toLocaleString()}</dd></div>
          {lines.filter(([, count], index) => index === 0 || count > 0).map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{count.toLocaleString()}</dd></div>)}
        </dl>
        {result.model && <p className="ui-help">使用的模型：<span translate="no">{result.model}</span></p>}
        {result.fallbackReason && <p className="ui-help">OpenCode 密钥不可用（{result.fallbackReason}），已改用免费模型。</p>}
        {result.thumbnails > 0 && <p className="ui-help">微信服务器会清理较早的原图，这部分图片只能保存本机留下的缩略图。</p>}
        {result.failed > 0 && <p className="ui-help">未能保存的图片及原因见保存文件夹中的“图片清单.csv”。</p>}
        {result.filePath && <p className="ui-help" translate="no">{result.filePath}</p>}
      </>}
    </div>
  )
}

const FORMAT_OPTIONS: Array<{ value: SnsExportFormat; label: string }> = [
  { value: 'html', label: '网页' },
  { value: 'markdown', label: 'Markdown' },
  { value: 'json', label: 'JSON' },
  { value: 'arkmejson', label: 'ARKME JSON' },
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

export const SnsExportDialog: React.FC<SnsExportDialogProps> = ({ open, authors, authorsLoading, usernames, keyword, onClose, onDone }) => {
  const [content, setContent] = useState<'posts' | 'images'>('posts')
  const [people, setPeople] = useState<'all' | 'selected'>('all')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [smart, setSmart] = useState(false)
  const [criterion, setCriterion] = useState('')
  const [threshold, setThreshold] = useState(0.5)
  const [groupByAuthor, setGroupByAuthor] = useState(true)
  const [imageCount, setImageCount] = useState<{ images: number; people: number } | 'loading' | 'failed'>('loading')
  const imageTask = useLiveTask(LIVE_TASK.snsImageExport)
  const decision = useDecisionStatus()
  const [format, setFormat] = useState<SnsExportFormat>('html')
  const [preset, setPreset] = useState<DatePreset>('all')
  const [customStart, setCustomStart] = useState('')
  const [customEnd, setCustomEnd] = useState('')
  const [exportImages, setExportImages] = useState(true)
  const [exportLivePhotos, setExportLivePhotos] = useState(false)
  const [exportVideos, setExportVideos] = useState(false)
  const [outputDir, setOutputDir] = useState('')
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<{ current: number; total: number; status: string } | null>(null)
  const [result, setResult] = useState<{ summary: string; dir: string; failed: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const taskIdRef = useRef(`sns-export-${Date.now()}`)

  useEffect(() => {
    if (!open) return
    setRunning(false)
    setProgress(null)
    setResult(null)
    setError(null)
    setPeople(usernames?.length ? 'selected' : 'all')
    setSelected(new Set(usernames))
    // 图片导出可以在后台继续：重新打开时直接回到它的进度或结果。
    if (liveTask(LIVE_TASK.snsImageExport).getState().status !== 'idle') setContent('images')
    let active = true
    void window.electronAPI.config.get('exportPath').then((path) => {
      if (active && typeof path === 'string' && path) setOutputDir((current) => current || path)
    }).catch(() => undefined)
    taskIdRef.current = `sns-export-${Date.now()}`
    return () => { active = false }
    // 打开期间侧栏筛选不会改变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  const rangeProblem = (range: { start?: number; end?: number }): string | null => {
    if (preset === 'custom' && (!range.start || !range.end)) return '请选择开始日期和结束日期'
    return range.start !== undefined && range.end !== undefined && range.start > range.end ? '开始日期不能晚于结束日期' : null
  }

  const imageRunning = imageTask.status === 'running'
  const imageResult = (imageTask.status === 'done' && imageTask.finishedAt !== dismissedResultAt ? imageTask.detail?.result : undefined) as SnsImageExportResult | undefined
  const selectedKey = [...selected].sort().join(',')
  const imageScopeReady = content === 'images' && !imageRunning && !imageResult

  useEffect(() => {
    if (!open || !imageScopeReady) return
    const range = resolveRange()
    if (rangeProblem(range) || (people === 'selected' && !selected.size)) {
      setImageCount({ images: 0, people: 0 })
      return
    }
    let active = true
    setImageCount('loading')
    const timer = window.setTimeout(() => {
      window.electronAPI.sns.countImages({ usernames: people === 'selected' ? [...selected] : undefined, keyword, startTime: range.start, endTime: range.end })
        .then((r) => {
          if (!active || r.superseded) return
          setImageCount(r.success ? { images: r.images ?? 0, people: r.people ?? 0 } : 'failed')
        })
        .catch(() => { if (active) setImageCount('failed') })
    }, 350)
    return () => { active = false; window.clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, imageScopeReady, people, selectedKey, keyword, preset, customStart, customEnd])

  const startImageExport = async () => {
    const range = resolveRange()
    const problem = rangeProblem(range) ||
      (people === 'selected' && !selected.size ? '请至少选择一位发布者' : null) ||
      (smart && !criterion.trim() ? '请填写需要什么样的图片' : null)
    if (problem) return setError(problem)
    setError(null)
    const taskId = `sns-images-${Date.now()}`
    const task = liveTask(LIVE_TASK.snsImageExport)
    task.start('正在读取朋友圈…')
    task.update({ detail: { taskId } })
    try {
      const r = await window.electronAPI.sns.exportImages({
        taskId, outputDir: outputDir.trim(), groupByAuthor, keyword,
        usernames: people === 'selected' ? [...selected] : undefined,
        startTime: range.start, endTime: range.end,
        decision: smart ? { criterion: criterion.trim(), threshold } : undefined,
      })
      // 终态由主进程快照给出；这里只处理任务根本没有开始的情况。
      if (!r.success && task.getState().status === 'running') task.update({ status: 'failed', error: r.error || '导出失败' })
    } catch (failure) {
      task.update({ status: 'failed', error: String(failure) })
    }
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
    const problem = rangeProblem(range) || (people === 'selected' && !selected.size ? '请至少选择一位发布者' : null)
    if (problem) return setError(problem)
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
        usernames: people === 'selected' ? [...selected] : undefined,
        keyword,
        exportMedia: exportImages || exportLivePhotos || exportVideos,
        exportImages,
        exportLivePhotos,
        exportVideos,
        ...range,
      })
      if (r.success) {
        const dir = r.filePath || outputDir
        const count = r.postCount ?? 0
        const mediaCount = r.mediaCount ?? 0
        const failed = r.mediaFailed ?? 0
        const summary = `已导出 ${count} 条动态${mediaCount > 0 ? `、${mediaCount} 个图片和视频` : ''}`
        onDone(summary)
        setOutputDir(dir)
        setResult({ summary, dir, failed })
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

  const images = content === 'images'
  const imageDetail = imageTask.detail as { current?: number; total?: number; saved?: number; taskId?: string } | undefined
  const imageError = images && imageTask.status === 'failed' ? imageTask.error || '导出失败' : null

  const imageSummary = !outputDir.trim() ? '请选择保存文件夹'
    : people === 'selected' && !selected.size ? '请至少选择一位发布者'
      : imageCount === 'loading' ? '正在统计图片…'
        : imageCount === 'failed' ? '未能统计图片数量，仍可导出'
          : imageCount.images ? `共 ${imageCount.images.toLocaleString()} 张图片，来自 ${imageCount.people} 位发布者` : '当前范围内没有图片'

  const actions = images && imageRunning ? (
    <>
      <button type="button" className="ghost-btn" onClick={onClose}>后台运行</button>
      <button type="button" className="danger-btn" disabled={!imageDetail?.taskId} onClick={() => {
        if (imageDetail?.taskId) void window.electronAPI.export.cancelTask(imageDetail.taskId).catch(failure => setError(String(failure)))
      }}>
        <Square size={13} fill="currentColor" />取消导出
      </button>
    </>
  ) : images && imageResult ? (
    <>
      <button type="button" className="ghost-btn" onClick={() => { dismissedResultAt = imageTask.finishedAt || 0; liveTask(LIVE_TASK.snsImageExport).reset() }}>再次导出</button>
      {imageResult.filePath && <button type="button" className="primary-btn" onClick={() => void window.electronAPI.shell.openPath(imageResult.filePath!)}>
        <FolderOpen size={14} />打开文件夹
      </button>}
    </>
  ) : result ? (
    <button type="button" className="primary-btn" onClick={() => void window.electronAPI.shell.openPath(outputDir)}>
      <FolderOpen size={14} />打开文件夹
    </button>
  ) : running ? (
    <button type="button" className="danger-btn" onClick={() => {
      void window.electronAPI.export.cancelTask(taskIdRef.current).catch(failure => setError(String(failure)))
    }}>
      <Square size={13} fill="currentColor" />取消导出
    </button>
  ) : (
    <>
      {images && <span className="sns-image-count" role="status">{imageSummary}</span>}
      <button type="button" className="ghost-btn" onClick={onClose}>关闭</button>
      <button type="button" className="primary-btn" disabled={(images && smart && (!decision || !!decision.error)) || !outputDir.trim() || (images && typeof imageCount === 'object' && imageCount.images === 0)}
        onClick={() => void (images ? startImageExport() : startExport())}>开始导出</button>
    </>
  )

  return (
    <WorkspaceDialog title="导出朋友圈" icon={<Download size={16} />} onClose={onClose}
      closeDisabled={running} actions={actions}>
      {images && imageRunning ? (
        <div className="ui-field" role="status">
          <div className="progress-track">
            <div className="progress-fill" style={{ width: Math.max(4, imageTask.progress) + '%' }} />
          </div>
          <span>{imageTask.message}</span>
          {Boolean(imageDetail?.total) && <span>{`已处理 ${imageDetail?.current ?? 0} / ${imageDetail?.total} 张，已保存 ${imageDetail?.saved ?? 0} 张`}</span>}
          <p className="ui-help">关闭窗口后会继续导出，进度显示在左下角。取消后会删除本次已保存的文件。</p>
        </div>
      ) : images && imageResult ? <ImageExportResult result={imageResult} /> : result ? (
        <div className="sns-image-result" role="status">
          <p>{result.summary}</p>
          {result.failed > 0 && <p className="ui-help">{`${result.failed} 个图片或视频未能保存，原文件可能已从微信服务器清理。`}</p>}
          <p className="ui-help" translate="no">{result.dir}</p>
        </div>
      ) : (
        <>
          <div className="form-line" role="group" aria-label="导出内容">
            <span>导出内容</span>
            <div className="ui-segmented">
              <button type="button" disabled={running} aria-pressed={!images} onClick={() => { setContent('posts'); setError(null) }}>全部动态</button>
              <button type="button" disabled={running} aria-pressed={images} onClick={() => { setContent('images'); setError(null) }}>仅图片</button>
            </div>
            <p className="ui-help">{images ? '把图片保存到文件夹，可以按描述挑选。' : '保存文字、点赞和评论，可以同时保存图片和视频。'}</p>
          </div>
          <div className="form-line" role="group" aria-label="发布者">
            <span>发布者</span>
            <div className="ui-segmented">
              <button type="button" disabled={running} aria-pressed={people === 'all'} onClick={() => { setPeople('all'); setError(null) }}>所有人</button>
              <button type="button" disabled={running} aria-pressed={people === 'selected'} onClick={() => { setPeople('selected'); setError(null) }}>指定的人</button>
            </div>
            {people === 'selected' && <MultiPicker items={authors} selected={selected} onChange={next => { setSelected(next); setError(null) }}
              loading={authorsLoading} searchLabel="搜索发布者" emptyText="没有可选的发布者" />}
          </div>
          <div className="form-line" role="group" aria-label="时间">
            <span>时间</span>
            <div className="ui-segmented">
              {([
                ['all', '全部'],
                ['month', '最近 30 天'],
                ['year', '最近一年'],
                ['custom', '自定义'],
              ] as const).map(([value, label]) => (
                <button key={value} type="button" disabled={running} aria-pressed={preset === value} onClick={() => { setPreset(value); setError(null) }}>{label}</button>
              ))}
            </div>
            {preset === 'custom' && (
              <div className="form-dates">
                <input className="ui-input" type="date" aria-label="开始日期" max={customEnd || undefined} disabled={running} value={customStart} onChange={event => { setCustomStart(event.target.value); setError(null) }} />
                <span>至</span>
                <input className="ui-input" type="date" aria-label="结束日期" min={customStart || undefined} disabled={running} value={customEnd} onChange={event => { setCustomEnd(event.target.value); setError(null) }} />
              </div>
            )}
          </div>
          {keyword && <div className="form-line"><span>关键词</span><b translate="no">{keyword}</b></div>}
          {images ? <>
            <div className="form-line" role="group" aria-label="挑选图片">
              <span>挑选图片</span>
              <div className="ui-segmented">
                <button type="button" aria-pressed={!smart} onClick={() => { setSmart(false); setError(null) }}>全部图片</button>
                <button type="button" aria-pressed={smart} onClick={() => { setSmart(true); setError(null) }}>按描述挑选<em className="experimental-badge">实验功能</em></button>
              </div>
              {smart && <>
                <textarea className="ui-input" rows={2} maxLength={500} aria-label="图片描述" placeholder="例如：在海边拍的照片"
                  value={criterion} onChange={event => { setCriterion(event.target.value); setError(null) }} />
                <div className="decision-presets">
                  {IMAGE_PRESETS.map(text => <button key={text} type="button" className="chip" data-active={criterion === translateNow(text)} onClick={() => { setCriterion(translateNow(text)); setError(null) }}>{text}</button>)}
                </div>
                <div className="decision-strictness" role="group" aria-label="严格程度">
                  <span>严格程度</span>
                  <div className="ui-segmented">
                    {STRICTNESS.map(({ value, label }) => <button key={value} type="button" aria-pressed={threshold === value} onClick={() => setThreshold(value)}>{label}</button>)}
                  </div>
                </div>
                <DecisionNotice status={decision} content="images" />
              </>}
            </div>
            <div className="form-line">
              <span>整理方式</span>
              <label className="check-row">
                <input type="checkbox" checked={groupByAuthor} onChange={event => setGroupByAuthor(event.target.checked)} />
                每位发布者一个文件夹
              </label>
            </div>
          </> : <>
            <div className="form-line" role="group" aria-label="同时保存">
              <span>同时保存</span>
              <div className="form-checks">
                {([
                  ['图片', exportImages, setExportImages],
                  ['实况照片', exportLivePhotos, setExportLivePhotos],
                  ['视频', exportVideos, setExportVideos],
                ] as const).map(([label, checked, set]) => (
                  <label key={label} className="check-row"><input type="checkbox" disabled={running} checked={checked} onChange={event => set(event.target.checked)} />{label}</label>
                ))}
              </div>
            </div>
            <div className="form-line" role="group" aria-label="格式">
              <span>格式</span>
              <div className="ui-segmented">
                {FORMAT_OPTIONS.map(({ value, label }) => (
                  <button key={value} type="button" disabled={running} aria-pressed={format === value} onClick={() => setFormat(value)}>{label}</button>
                ))}
              </div>
            </div>
          </>}
          <div className="form-line">
            <label htmlFor="sns-export-path">保存到</label>
            <div className="path-row">
              <input id="sns-export-path" className="path-input ui-input" value={outputDir} placeholder="选择文件夹" readOnly disabled={running} />
              <button type="button" className="ghost-btn" disabled={running} onClick={() => void pickDir()}>浏览…</button>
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
          {(error || imageError) && <p className="wp-error" role="alert">{error || imageError}</p>}
        </>
      )}
    </WorkspaceDialog>
  )
}
