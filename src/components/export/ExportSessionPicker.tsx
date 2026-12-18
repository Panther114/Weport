import type { CSSProperties } from 'react'
import { Check, RefreshCw, Search, Star, Users, UserRound } from 'lucide-react'
import { Virtuoso } from 'react-virtuoso'

export type ExportSessionType = 'all' | 'private' | 'group' | 'official' | 'favorites'
export type ExportSelectionMode = 'all' | 'selected'
type ExportSessionKind = 'private' | 'group' | 'official'

export interface ExportSessionPickerItem {
  username: string
  displayName?: string
  summary?: string
  avatarUrl?: string
  messageCountHint?: number
}

interface ExportSessionPickerProps {
  sessions: ExportSessionPickerItem[]
  totalSessions?: number
  selectedIds: Set<string>
  favoriteIds: Set<string>
  favoritesReady: boolean
  selectionMode: ExportSelectionMode
  search: string
  type: ExportSessionType
  loading: boolean
  onSearchChange: (value: string) => void
  onTypeChange: (value: ExportSessionType) => void
  onSelectionModeChange: (value: ExportSelectionMode) => void
  onToggle: (username: string) => void
  onToggleFavorite: (username: string) => void
  onToggleVisible: () => void
  onRefresh: () => void
  allVisibleSelected: boolean
  disabled?: boolean
}

function getSessionType(username: string): ExportSessionKind {
  if (username.startsWith('gh_')) return 'official'
  if (username.endsWith('@chatroom')) return 'group'
  return 'private'
}

function getInitial(session: ExportSessionPickerItem): string {
  const name = String(session.displayName || session.username).trim()
  return name ? name.slice(0, 1).toUpperCase() : '?'
}

export default function ExportSessionPicker({
  sessions,
  totalSessions = sessions.length,
  selectedIds,
  favoriteIds,
  favoritesReady,
  selectionMode,
  search,
  type,
  loading,
  onSearchChange,
  onTypeChange,
  onSelectionModeChange,
  onToggle,
  onToggleFavorite,
  onToggleVisible,
  onRefresh,
  allVisibleSelected,
  disabled = false,
}: ExportSessionPickerProps) {
  const visibleRows = Math.max(3, Math.min(10, sessions.length))
  const allMode = selectionMode === 'all'

  return (
    <div className="export-session-picker">
      <header className="export-session-picker-head">
        <h2 className="exp-sec-head"><Users size={15} />选择会话</h2>
        <button className="ghost-btn icon-only" type="button" aria-label="刷新会话列表" title="刷新会话列表"
          disabled={disabled || loading} onClick={onRefresh}>
          <RefreshCw size={14} className={loading ? 'spin' : undefined} />
        </button>
      </header>

      <div className="export-session-picker-controls">
        <div className="ui-segmented" role="group" aria-label="导出范围">
          <button type="button" aria-pressed={allMode} disabled={disabled} onClick={() => onSelectionModeChange('all')}>全部会话</button>
          <button type="button" aria-pressed={!allMode} disabled={disabled} onClick={() => onSelectionModeChange('selected')}>仅选中</button>
        </div>
        <div className="export-session-picker-toolbar">
          <label className="export-session-search">
            <Search size={13} />
            <input
              type="search"
              value={search}
              onChange={(event) => onSearchChange(event.target.value)}
              placeholder="搜索会话名或微信号"
              aria-label="搜索导出会话"
              disabled={disabled || loading}
            />
          </label>
          <div className="ui-segmented export-session-filters" role="group" aria-label="会话类型">
            <button type="button" aria-pressed={type === 'all'} disabled={disabled} onClick={() => onTypeChange('all')}>全部</button>
            <button type="button" aria-pressed={type === 'private'} disabled={disabled} onClick={() => onTypeChange('private')}>私聊</button>
            <button type="button" aria-pressed={type === 'group'} disabled={disabled} onClick={() => onTypeChange('group')}>群聊</button>
            <button type="button" aria-pressed={type === 'official'} disabled={disabled} onClick={() => onTypeChange('official')}>公众号</button>
            <button type="button" aria-pressed={type === 'favorites'} disabled={disabled} onClick={() => onTypeChange('favorites')}>收藏</button>
          </div>
        </div>
        <div className="export-session-status">
          <span role="status">{loading ? '正在读取会话…' : allMode ? '全部 ' + totalSessions + ' 个（筛选只影响列表显示，不改变导出范围）' : '已选 ' + selectedIds.size + ' 个 · 显示 ' + sessions.length + ' 个'}</span>
          {!allMode && <button className="ghost-btn compact" type="button" disabled={disabled || loading || sessions.length === 0} onClick={onToggleVisible}>
            {allVisibleSelected ? '取消全选当前' : '全选当前'}
          </button>}
        </div>
      </div>

      <div className="export-session-list" role="group" aria-label="导出会话列表"
        style={{ '--export-visible-rows': visibleRows } as CSSProperties}>
        {loading ? (
          <div className="export-session-empty">正在加载会话…</div>
        ) : sessions.length === 0 ? (
          <div className="export-session-empty">没有匹配的会话。请更换关键词或清除筛选条件。</div>
        ) : (
          <Virtuoso
            data={sessions}
            style={{ height: '100%' }}
            overscan={240}
            computeItemKey={(_index, session) => session.username}
            itemContent={(_index, session) => {
              const selected = !allMode && selectedIds.has(session.username)
              const sessionType = getSessionType(session.username)
              const count = Number(session.messageCountHint)
              const favorite = favoriteIds.has(session.username)
              return (
                <div key={session.username} className="export-session-row-wrap">
                  <button
                    type="button"
                    aria-label={session.displayName || session.username}
                    aria-pressed={allMode ? undefined : selected}
                    className="export-session-row"
                    data-selected={selected}
                    disabled={disabled || allMode}
                    onClick={() => onToggle(session.username)}
                  >
                    {!allMode && <span className="export-session-check" aria-hidden="true">
                      {selected && <Check size={11} strokeWidth={2.5} />}
                    </span>}
                    {session.avatarUrl ? (
                      <img className="export-session-avatar" src={session.avatarUrl} alt="" />
                    ) : (
                      <span className={`export-session-avatar fallback ${sessionType}`}>
                        {sessionType === 'group' ? <Users size={13} /> : sessionType === 'private' ? getInitial(session) : <UserRound size={13} />}
                      </span>
                    )}
                    <span className="export-session-copy">
                      <strong>{session.displayName || session.username}</strong>
                      <span>{session.summary || session.username}</span>
                    </span>
                    <span className="export-session-count">
                      {Number.isFinite(count) && count >= 0 ? count.toLocaleString() : ''}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="export-session-favorite"
                    data-favorite={favorite}
                    aria-label={favorite ? `取消收藏 ${session.displayName || session.username}` : `收藏 ${session.displayName || session.username}`}
                    aria-pressed={favorite}
                    title={favorite ? '取消收藏' : '收藏联系人'}
                    disabled={disabled || !favoritesReady}
                    onClick={(event) => {
                      event.stopPropagation()
                      onToggleFavorite(session.username)
                    }}
                  >
                    <Star size={14} fill={favorite ? 'currentColor' : 'none'} />
                  </button>
                </div>
              )
            }}
          />
        )}
      </div>
    </div>
  )
}
