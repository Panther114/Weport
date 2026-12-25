import { useMemo, useState } from 'react'
import { Check, Search } from 'lucide-react'
import { Virtuoso } from 'react-virtuoso'
import { Avatar } from '../Avatar'
import './multiPicker.css'

export interface MultiPickerItem {
  id: string
  label: string
  avatarUrl?: string
  /** 行尾的数量，例如动态条数。 */
  count?: number
}

interface MultiPickerProps {
  items: MultiPickerItem[]
  selected: ReadonlySet<string>
  onChange: (next: Set<string>) => void
  searchLabel: string
  emptyText: string
  max?: number
  loading?: boolean
  disabled?: boolean
}

const ROW_HEIGHT = 36
const VISIBLE_ROWS = 5

/** 可搜索的多选列表，直接放在表单里（原生 dialog 之上不能再叠浮层）。 */
export function MultiPicker({ items, selected, onChange, searchLabel, emptyText, max = Infinity, loading, disabled }: MultiPickerProps) {
  const [query, setQuery] = useState('')
  // 打开时已选的排在最前；勾选过程中不重排，避免行在光标下移动。
  const [pinned] = useState(() => new Set(selected))
  const visible = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const matches = keyword ? items.filter((item) => item.label.toLowerCase().includes(keyword) || item.id.toLowerCase().includes(keyword)) : items
    return [...matches.filter((item) => pinned.has(item.id)), ...matches.filter((item) => !pinned.has(item.id))]
  }, [items, query, pinned])
  const full = selected.size >= max

  const toggle = (id: string) => {
    const next = new Set(selected)
    if (!next.delete(id)) next.add(id)
    onChange(next)
  }

  return (
    <div className="multi-picker" data-disabled={disabled || undefined}>
      <div className="multi-picker-head">
        <Search size={13} aria-hidden="true" />
        <input type="search" value={query} placeholder={searchLabel} aria-label={searchLabel} disabled={disabled} onChange={(event) => setQuery(event.target.value)} />
        <span role="status">{max < Infinity ? `已选 ${selected.size} / ${max}` : `已选 ${selected.size}`}</span>
        <button type="button" disabled={disabled || !selected.size} onClick={() => onChange(new Set())}>清空</button>
      </div>
      {visible.length ? (
        <div role="group" aria-label={searchLabel} style={{ height: Math.min(VISIBLE_ROWS, visible.length) * ROW_HEIGHT }}>
          <Virtuoso data={visible} fixedItemHeight={ROW_HEIGHT} style={{ height: '100%' }} computeItemKey={(_index, item) => item.id}
            itemContent={(_index, item) => {
              const checked = selected.has(item.id)
              return (
                <button type="button" role="checkbox" aria-checked={checked} className="multi-picker-row" disabled={disabled || (full && !checked)} onClick={() => toggle(item.id)}>
                  <span className="multi-picker-check" aria-hidden="true">{checked && <Check size={11} strokeWidth={2.6} />}</span>
                  <Avatar src={item.avatarUrl} name={item.label} username={item.id} size={24} />
                  <span className="multi-picker-label" translate="no">{item.label}</span>
                  {item.count !== undefined && <span className="multi-picker-count">{item.count.toLocaleString()}</span>}
                </button>
              )
            }} />
        </div>
      ) : <p className="multi-picker-empty">{loading ? '正在读取…' : query ? '没有匹配的结果' : emptyText}</p>}
    </div>
  )
}
