import { useEffect, useRef, useState } from 'react'
import { Download } from 'lucide-react'
import { ExportDateFields } from '../export/ExportDateFields'
import { WorkspaceDialog } from '../ui/WorkspaceDialog'
import { exportDateRange } from '../../utils/exportDateRange'
import type { ReaderExportOptions as Options } from './readerExport'

export function ReaderExportOptions({ busy, onExport, onClose }: {
  busy: boolean
  onExport: (options: Options) => void
  onClose: () => void
}) {
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [policy, setPolicy] = useState<NonNullable<Options['mediaPolicy']>>('best-available')
  const [error, setError] = useState('')
  const editedPolicy = useRef(false)

  useEffect(() => {
    let active = true
    void window.electronAPI.config.get('exportMediaPolicy').then(value => {
      if (active && !editedPolicy.current) setPolicy(value === 'original-only' ? 'original-only' : 'best-available')
    }).catch(() => {})
    return () => { active = false }
  }, [])

  function submit() {
    try {
      onExport({ mediaPolicy: policy, dateRange: exportDateRange(start, end) })
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  return (
    <WorkspaceDialog title="导出本会话" icon={<Download size={16} />} className="reader-export-options"
      onClose={onClose} actions={
        <>
          <button type="button" className="ghost-btn" onClick={onClose}>关闭</button>
          <button type="button" className="primary-btn" disabled={busy} onClick={submit}>
            {busy ? '正在导出…' : '按以上设置导出本会话'}
          </button>
        </>
      }
    >
      <p className="ui-help">格式、媒体种类和目录沿用导出页设置。日期范围仅用于本次导出。</p>
      <ExportDateFields start={start} end={end} disabled={busy}
        onStart={value => { setStart(value); setError('') }}
        onEnd={value => { setEnd(value); setError('') }}
      />
      <p className="ui-help">使用本地时间，包含起止时刻。留空表示不限。</p>
      <label className="ui-field">图片策略
        <select className="ui-input" aria-label="阅读器导出图片策略" value={policy} disabled={busy} onChange={event => {
          editedPolicy.current = true
          setPolicy(event.target.value as typeof policy)
        }}>
          <option value="best-available">优先原图，缺失时使用本地可用图片</option>
          <option value="original-only">仅原图，无法确认原图时不导出该图片</option>
        </select>
      </label>
      {error && <p className="reader-gap-error" role="alert">{error}</p>}
    </WorkspaceDialog>
  )
}
