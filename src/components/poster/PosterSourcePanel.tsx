import { useEffect, useMemo, useState } from 'react'
import { Images, Loader2, MessageSquare, PenLine, RefreshCw, Search } from 'lucide-react'
import type { PosterSession, PosterSourceKind } from './posterTypes.ts'
import type { PosterChannelStatus } from './posterSource.ts'

/** 会话来源的读取条件。 */
export interface PosterSessionFilters {
    /** 'YYYY-MM-DD' 或空 */
    startDate: string
    endDate: string
    limit: number
    onlyMine: boolean
    onlyText: boolean
}

export interface PosterSourcePanelProps {
    source: PosterSourceKind
    onSourceChange: (source: PosterSourceKind) => void
    search: string
    onSearchChange: (value: string) => void
    sessions: PosterSession[]
    sessionsLoading: boolean
    sessionsError?: string | null
    channel: PosterChannelStatus
    activeSessionId: string | null
    /** 点一个会话就直接读取它的消息。 */
    onSelectSession: (session: PosterSession) => void
    onReloadSessions: () => void
    loadingItems: boolean
    /** 朋友圈 */
    snsUsername: string
    onSnsUsernameChange: (value: string) => void
    snsKeyword: string
    onSnsKeywordChange: (value: string) => void
    onLoadSns: () => void
    /** 手写文字 */
    manualText: string
    onManualTextChange: (value: string) => void
    manualSender: string
    onManualSenderChange: (value: string) => void
    onAddManualQuote: () => void
}

/** 一次挂上全部会话会让首次打开掉帧，所以先渲染一页，其余按需再加。 */
const SESSION_PAGE_SIZE = 40

const SOURCES = [
    { id: 'session', label: '聊天', icon: MessageSquare },
    { id: 'sns', label: '朋友圈', icon: Images },
    { id: 'manual', label: '手写文字', icon: PenLine },
] as const

export function PosterSourcePanel(props: PosterSourcePanelProps) {
    const keyword = props.search.trim().toLowerCase()
    const visible = useMemo(() => {
        // 公众号不是聊天，只在搜索时出现。
        if (!keyword) return props.sessions.filter((session) => session.kind !== 'official')
        return props.sessions.filter(
            (session) => session.name.toLowerCase().includes(keyword) || session.id.toLowerCase().includes(keyword)
        )
    }, [props.sessions, keyword])
    const authors = useMemo(() => props.sessions.filter((session) => session.kind === 'private'), [props.sessions])

    const [limit, setLimit] = useState(SESSION_PAGE_SIZE)
    useEffect(() => {
        setLimit(SESSION_PAGE_SIZE)
    }, [keyword, props.sessions.length])
    const shown = visible.slice(0, limit)
    const hidden = visible.length - shown.length

    return (
        <section className="poster-src" aria-label="选择内容">
            <div className="ui-segmented poster-src-tabs" role="group" aria-label="内容来源">
                {SOURCES.map((tab) => (
                    <button key={tab.id} type="button" aria-pressed={props.source === tab.id} data-source={tab.id} onClick={() => props.onSourceChange(tab.id)}>
                        <tab.icon size={14} />
                        {tab.label}
                    </button>
                ))}
            </div>

            {props.channel.missing.length > 0 && props.source !== 'manual' ? (
                <div className="poster-warn">请先连接微信。未连接时可以使用“手写文字”。</div>
            ) : null}

            {props.source === 'session' ? (
                <>
                    <div className="poster-search-row">
                        <label className="ui-search">
                            <Search size={14} aria-hidden="true" />
                            <input type="text" value={props.search} placeholder="搜索聊天" aria-label="搜索聊天" onChange={(event) => props.onSearchChange(event.target.value)} />
                        </label>
                        <button type="button" className="icon-btn" onClick={props.onReloadSessions} disabled={props.sessionsLoading} aria-label="刷新聊天列表" title="刷新聊天列表">
                            {props.sessionsLoading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                        </button>
                    </div>
                    {props.sessionsError ? <div className="poster-error">{props.sessionsError}</div> : null}
                    <div className="poster-session-list" role="listbox" aria-label="聊天列表">
                        {shown.map((session) => (
                            <button
                                key={session.id}
                                type="button"
                                role="option"
                                aria-selected={session.id === props.activeSessionId}
                                className="poster-session-row"
                                data-active={session.id === props.activeSessionId}
                                disabled={props.loadingItems}
                                onClick={() => props.onSelectSession(session)}
                            >
                                <span className="poster-session-name" translate="no">{session.name}</span>
                                {props.loadingItems && session.id === props.activeSessionId
                                    ? <Loader2 size={13} className="spin" />
                                    : <span className="poster-session-meta">{session.kind === 'group' ? '群聊' : session.kind === 'official' ? '公众号' : '私聊'}</span>}
                            </button>
                        ))}
                        {visible.length === 0 && !props.sessionsLoading ? (
                            <span className="poster-hint">{props.sessions.length === 0 ? '没有读取到聊天，请确认已连接微信。' : '没有匹配的聊天'}</span>
                        ) : null}
                        {hidden > 0 ? (
                            <button type="button" className="ui-link poster-more-sessions" onClick={() => setLimit((current) => current + SESSION_PAGE_SIZE)}>
                                {`显示更多（还有 ${hidden} 个）`}
                            </button>
                        ) : null}
                    </div>
                </>
            ) : null}

            {props.source === 'sns' ? (
                <div className="poster-form">
                    <label className="poster-line">
                        <span>发布者</span>
                        <select className="ui-input" value={props.snsUsername} onChange={(event) => props.onSnsUsernameChange(event.target.value)}>
                            <option value="">所有人</option>
                            {authors.map((author) => <option key={author.id} value={author.id}>{author.name}</option>)}
                        </select>
                    </label>
                    <label className="poster-line">
                        <span>关键词</span>
                        <input className="ui-input" type="text" value={props.snsKeyword} placeholder="可不填" onChange={(event) => props.onSnsKeywordChange(event.target.value)}
                            onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && !props.loadingItems) props.onLoadSns() }} />
                    </label>
                    <button type="button" className="secondary-btn" disabled={props.loadingItems} onClick={props.onLoadSns}>
                        {props.loadingItems ? <Loader2 size={14} className="spin" /> : <Images size={14} />}
                        读取最近 30 条动态
                    </button>
                    <span className="poster-hint">也可以在朋友圈页面点动态右上角的海报按钮，直接用那一条制作。</span>
                </div>
            ) : null}

            {props.source === 'manual' ? (
                <div className="poster-form">
                    <textarea className="ui-input" rows={6} value={props.manualText} placeholder="输入或粘贴一段文字" aria-label="文字内容" onChange={(event) => props.onManualTextChange(event.target.value)} />
                    <label className="poster-line">
                        <span>署名</span>
                        <input className="ui-input" type="text" value={props.manualSender} placeholder="我" onChange={(event) => props.onManualSenderChange(event.target.value)} />
                    </label>
                    <button type="button" className="secondary-btn" disabled={props.manualText.trim().length === 0} onClick={props.onAddManualQuote}>
                        加入海报
                    </button>
                </div>
            ) : null}
        </section>
    )
}
