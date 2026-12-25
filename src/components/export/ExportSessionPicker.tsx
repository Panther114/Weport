import { useEffect, useRef } from 'react'
import { sessionKindOf } from '../../utils/sessionKind'
import { Check, RefreshCw, Search, Star, Users, UserRound, X } from 'lucide-react'
import { Virtuoso } from 'react-virtuoso'

export type ExportSessionType = 'all' | 'private' | 'group' | 'official' | 'favorites' | 'selected'

export interface ExportSessionPickerItem {
  username: string
  displayName?: string
  summary?: string
  avatarUrl?: string
  messageCountHint?: number
  /** 最近一条消息的时间（秒），列表按它排序。 */
  lastAt?: number
}

interface ExportSessionPickerProps {
  sessions: ExportSessionPickerItem[]
  selectedIds: Set<string>
  favoriteIds: Set<string>
  favoritesReady: boolean
  search: string
  type: ExportSessionType
  loading: boolean
  onSearchChange: (value: string) => void
  onTypeChange: (value: ExportSessionType) => void
  onToggle: (username: string) => void
  onToggleFavorite: (username: string) => void
  onToggleVisible: () => void
  onClear: () => void
  /** 导出时跳过免打扰会话与公众号。 */
  skipMuted: boolean
  onSkipMutedChange: (value: boolean) => void
  onRefresh: () => void
  allVisibleSelected: boolean
  disabled?: boolean
}

function getInitial(session: ExportSessionPickerItem): string {
  const name = String(session.displayName || session.username).trim()
  return name ? name.slice(0, 1).toUpperCase() : '?'
}

const ROW_HEIGHT = 28

const FILTERS: Array<[ExportSessionType, string]> = [
  ['all', '全部'], ['private', '私聊'], ['group', '群聊'], ['official', '公众号'], ['favorites', '收藏'],
]

/** 今天显示时刻，今年显示月日，更早显示年月日。 */
function lastActive(seconds?: number): string {
  if (!seconds) return ''
  const date = new Date(seconds * 1000)
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  if (date.toDateString() === now.toDateString()) return `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return date.getFullYear() === now.getFullYear() ? day : `${date.getFullYear()}-${day}`
}

export default function ExportSessionPicker({
  sessions, selectedIds, favoriteIds, favoritesReady, search, type, loading,
  onSearchChange, onTypeChange, onToggle, onToggleFavorite, onToggleVisible, onClear, onRefresh,
  allVisibleSelected, skipMuted, onSkipMutedChange, disabled = false,
}: ExportSessionPickerProps) {
  const selectAllRef = useRef<HTMLInputElement>(null)
  const someVisibleSelected = !allVisibleSelected && sessions.some((session) => selectedIds.has(session.username))
  useEffect(() => { if (selectAllRef.current) selectAllRef.current.indeterminate = someVisibleSelected }, [someVisibleSelected])

  return (
    <div className="export-session-picker">
      <header className="export-session-picker-head">
        <h2 className="exp-sec-head"><span className="exp-num">1</span>选择会话</h2>
        <button className="icon-btn-ghost" type="button" aria-label="刷新会话列表" title="刷新会话列表" disabled={disabled || loading} onClick={onRefresh}>
          <RefreshCw size={14} className={loading ? 'spin' : undefined} />
        </button>
      </header>

      <div className="export-session-picker-toolbar">
        <label className="ui-search">
          <Search size={14} aria-hidden="true" />
          <input type="search" value={search} onChange={(event) => onSearchChange(event.target.value)}
            placeholder="搜索名称或微信号" aria-label="搜索导出会话" disabled={disabled || loading} />
          {search && <button type="button" title="清除" aria-label="清除搜索" onClick={() => onSearchChange('')}><X size={13} /></button>}
        </label>
        <div className="ui-segmented" role="group" aria-label="会话类型">
          {FILTERS.map(([value, label]) => <button key={value} type="button" aria-pressed={type === value} disabled={disabled} onClick={() => onTypeChange(value)}>{label}</button>)}
        </div>
      </div>

      <div className="export-session-bulk">
        <label className="check-row">
          <input ref={selectAllRef} type="checkbox" checked={allVisibleSelected} disabled={disabled || loading || !sessions.length} onChange={onToggleVisible} />
          <span>{loading ? '正在读取会话…' : `全选列表中的 ${sessions.length} 个会话`}</span>
        </label>
        {selectedIds.size > 0 && <>
          <button type="button" className="ui-link" aria-pressed={type === 'selected'} disabled={disabled} onClick={() => onTypeChange(type === 'selected' ? 'all' : 'selected')}>
            {type === 'selected' ? '返回全部会话' : `查看已选 ${selectedIds.size} 个`}
          </button>
          <button type="button" className="ui-link" disabled={disabled} onClick={() => { onClear(); if (type === 'selected') onTypeChange('all') }}>清空选择</button>
        </>}
      </div>

      <div className="export-session-list" role="group" aria-label="导出会话列表">
        {loading ? <div className="export-session-empty">正在读取会话…</div>
          : sessions.length === 0 ? <div className="export-session-empty">没有符合条件的会话</div>
            : (
              <Virtuoso
                data={sessions}
                style={{ height: '100%' }}
                fixedItemHeight={ROW_HEIGHT}
                overscan={240}
                computeItemKey={(_index, session) => session.username}
                itemContent={(_index, session) => {
                  const selected = selectedIds.has(session.username)
                  const kind = sessionKindOf(session.username)
                  const favorite = favoriteIds.has(session.username)
                  const name = session.displayName || session.username
                  return (
                    <div className="export-session-row-wrap" data-selected={selected}>
                      <button type="button" aria-label={name} aria-pressed={selected} className="export-session-row" disabled={disabled}
                        title={session.displayName ? `${session.displayName}\n${session.username}` : session.username} onClick={() => onToggle(session.username)}>
                        <span className="export-session-check" aria-hidden="true">{selected && <Check size={11} strokeWidth={3} />}</span>
                        {session.avatarUrl ? <img className="export-session-avatar" src={session.avatarUrl} alt="" loading="lazy" decoding="async" /> : (
                          <span className="export-session-avatar" translate="no">
                            {kind === 'group' ? <Users size={12} /> : kind === 'private' ? getInitial(session) : <UserRound size={12} />}
                          </span>
                        )}
                        <strong translate="no">{name}</strong>
                        <span className="export-session-summary" translate="no">{session.summary}</span>
                        <time>{lastActive(session.lastAt)}</time>
                      </button>
                      <button type="button" className="export-session-favorite" aria-label={favorite ? `取消收藏 ${name}` : `收藏 ${name}`} aria-pressed={favorite}
                        title={favorite ? '取消收藏' : '收藏'} disabled={disabled || !favoritesReady} onClick={() => onToggleFavorite(session.username)}>
                        <Star size={13} fill={favorite ? 'currentColor' : 'none'} />
                      </button>
                    </div>
                  )
                }}
              />
            )}
      </div>

      <label className="check-row export-session-foot" title="导出时按微信当前的免打扰设置判断">
        <input type="checkbox" checked={skipMuted} disabled={disabled} onChange={(event) => onSkipMutedChange(event.target.checked)} />
        跳过已设为免打扰的会话和公众号
      </label>
    </div>
  )
}
