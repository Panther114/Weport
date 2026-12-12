interface ExportDateFieldsProps {
  start: string
  end: string
  onStart: (value: string) => void
  onEnd: (value: string) => void
  disabled: boolean
}

export function ExportDateFields({ start, end, onStart, onEnd, disabled }: ExportDateFieldsProps) {
  return (
    <div className="export-date-fields">
      <label className="ui-field">开始时间
        <input className="ui-input" type="datetime-local" step="1" aria-label="导出开始时间"
          value={start} max={end || undefined} disabled={disabled} onChange={event => onStart(event.target.value)} />
      </label>
      <label className="ui-field">结束时间
        <input className="ui-input" type="datetime-local" step="1" aria-label="导出结束时间"
          value={end} min={start || undefined} disabled={disabled} onChange={event => onEnd(event.target.value)} />
      </label>
    </div>
  )
}
