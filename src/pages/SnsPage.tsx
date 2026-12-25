import { pushToast } from '../components/ui/ToastStack'
import { readTimelinePage, type TimelineCursor } from '../utils/snsPagination'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  CalendarDays,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Images,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  ShieldOff,
  Users2,
  X,
} from 'lucide-react'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import type { SnsPost } from '../types/sns'
import { Avatar } from '../components/Avatar'
import { CountUp } from '../components/CountUp'
import { SnsPostItem } from '../components/sns/SnsPostItem'
import { SnsPreviewLightbox } from '../components/sns/SnsPreviewLightbox'
import { ContactSnsTimelineDialog } from '../components/sns/ContactSnsTimelineDialog'
import { SnsExportDialog } from '../components/sns/SnsExportDialog'
import { useEscape } from '../utils/useEscape'
import { formatTimeOfDay } from '../utils/clockTime'
import FloatingLayer from '../components/ui/FloatingLayer'
import { EmptyState } from '../components/EmptyState'
import { snsPreviewId, snsPreviewItems, type SnsPreviewItem } from '../utils/snsMedia'
import '../components/sns/sns.css'
import { useLiveTask } from '../hooks/useLiveTask'
import { LIVE_TASK, liveTask } from '../utils/liveTask'

const PAGE_SIZE = 20
/** 与 sns.css 的 .sns-author 高度一致。 */
const AUTHOR_ROW = 32
const SNS_PAGE_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const SNS_PAGE_CACHE_POST_LIMIT = 200
const SNS_AUTHOR_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const SNS_PAGE_CACHE_SCOPE_FALLBACK = '__default__'

interface SnsAuthor {
  username: string
  displayName: string
  avatarUrl?: string
  postCount?: number
}

interface OverviewStats {
  totalPosts: number
  totalFriends: number
  myPosts: number | null
}

interface CacheMigrationStatus {
  needed: boolean
  inProgress: boolean
  totalFiles: number
  items: { label: string; fileCount: number }[]
}

interface SnsPageCachePayload {
  updatedAt: number
  overviewStats?: OverviewStats
  posts: unknown[]
}

interface SnsAuthorCachePayload {
  updatedAt: number
  authors: SnsAuthor[]
}

const toDayStart = (ts: number) => Math.floor(new Date(ts * 1000).setHours(0, 0, 0, 0) / 1000)
const toDayKey = (ts: number) => {
  const d = new Date(ts * 1000)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

export default function SnsPage({ accountId, onPoster }: { accountId: string; onPoster?: (post: SnsPost) => void }) {
  const [authors, setAuthors] = useState<SnsAuthor[]>([])
  const [authorsLoading, setAuthorsLoading] = useState(true)
  const [authorSearch, setAuthorSearch] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [keyword, setKeyword] = useState('')
  const [keywordDraft, setKeywordDraft] = useState('')
  const [searchComments, setSearchComments] = useState(false)
  const [dateJump, setDateJump] = useState<{ start: number; end: number } | null>(null)
  const [posts, setPosts] = useState<SnsPost[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [feedLoading, setFeedLoading] = useState(false)
  const [feedError, setFeedError] = useState<string | null>(null)
  const [overview, setOverview] = useState<OverviewStats | null>(null)
  const [antiDelete, setAntiDelete] = useState<'unknown' | 'installed' | 'uninstalled'>('unknown')
  const [protection, setProtection] = useState<Awaited<ReturnType<Window['electronAPI']['sns']['getProtectionState']>>['state']>(null)
  const [antiDeleteBusy, setAntiDeleteBusy] = useState(false)
  const antiDeleteOperationRef = useRef(false)
  /** 本次停留期间是否在等待微信退出：只有等到结果时才需要告诉用户。 */
  const awaitingProtectionRef = useRef(false)
  const [migration, setMigration] = useState<CacheMigrationStatus | null>(null)
  const migrationTask = useLiveTask(LIVE_TASK.snsCacheMigration)
  const migrationBusy = migrationTask.status === 'running'
  const migrationProgress =
    migrationTask.status === 'running' || migrationTask.status === 'failed'
      ? {
          current: Math.max(0, Number(migrationTask.detail?.current) || 0),
          total: Math.max(0, Number(migrationTask.detail?.total) || 0),
          status:
            migrationTask.status === 'failed'
              ? migrationTask.error || migrationTask.message || '整理失败'
              : migrationTask.message || '正在准备…',
        }
      : null
  const [exportOpen, setExportOpen] = useState(false)
  const [authorDialog, setAuthorDialog] = useState<SnsAuthor | null>(null)
  const [debugPost, setDebugPost] = useState<SnsPost | null>(null)
  // 按媒体标识而不是下标定位：查看期间自动刷新会在列表前面插入新动态。
  const [preview, setPreview] = useState<SnsPreviewItem | string | null>(null)
  const previewItems = useMemo(() => (typeof preview === 'string' ? snsPreviewItems(posts) : preview ? [preview] : []), [posts, preview])
  const previewIndex = typeof preview === 'string' ? previewItems.findIndex((item) => item.id === preview) : preview ? 0 : -1
  const [hasNewer, setHasNewer] = useState(false)
  const [refreshSpin, setRefreshSpin] = useState(false)
  const [showJumpPopover, setShowJumpPopover] = useState(false)
  const [jumpPopoverDate, setJumpPopoverDate] = useState<Date>(new Date())
  const [jumpDateCounts, setJumpDateCounts] = useState<Record<string, number>>({})
  const [jumpDateCountsLoading, setJumpDateCountsLoading] = useState(false)
  const [calendarFailed, setCalendarFailed] = useState(false)
  const calendarRevision = useRef(0)
  useEffect(() => () => { calendarRevision.current++ }, [accountId])
  const postsRef = useRef(posts)
  postsRef.current = posts
  const feedRef = useRef<HTMLDivElement | null>(null)
  const jumpPopoverRef = useRef<HTMLDivElement | null>(null)
  const dateAnchorRef = useRef<HTMLButtonElement | null>(null)
  const virtuosoRef = useRef<VirtuosoHandle | null>(null)
  /** 递增即取消正在进行的位置保持（用户滚动或筛选条件变化）。 */
  const holdRef = useRef(0)
  const loadingRef = useRef(false)
  const cursorRef = useRef<TimelineCursor | null>(null)
  const [lastRead, setLastRead] = useState(0)
  const retryRef = useRef<'refresh' | 'more' | 'newer'>('refresh')
  const requestSeqRef = useRef(0)
  const scrollAdjustmentRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  const autoRefreshTimer = useRef<number | undefined>(undefined)
  // 时间跳转月份计数缓存（monthKey → 日期计数）
  const jumpDateCountsCacheRef = useRef<Map<string, Record<string, number>>>(new Map())
  // 朋友圈页缓存作用域（按账号隔离）
  const cacheScopeRef = useRef<string | null>(null)
  const feedElRef = useRef<HTMLElement | null>(null)

  const activeUsernames = useMemo(() => Array.from(selected), [selected])
  const scopeKey = useMemo(
    () => `${activeUsernames.join(',')}|${keyword}|${dateJump ? `${dateJump.start}-${dateJump.end}` : ''}`,
    [activeUsernames, keyword, dateJump],
  )
  // 没有关键词时「含评论」不影响结果。
  const commentSearch = searchComments && !!keyword
  // 发布者侧栏搜索：只过滤列表显示，不影响动态流查询（中英/拼音前缀按 displayName 匹配）
  const authorKw = authorSearch.trim().toLowerCase()
  const visibleAuthors = useMemo(() => {
    if (!authorKw) return authors
    return authors.filter((a) =>
      (a.displayName || '').toLowerCase().includes(authorKw) ||
      (a.username || '').toLowerCase().includes(authorKw),
    )
  }, [authors, authorKw])

  // ------------------------------------------------------------------ 页缓存
  const ensureCacheScope = useCallback(async (): Promise<string> => {
    if (cacheScopeRef.current) return cacheScopeRef.current
    let wxid = ''
    try {
      wxid = String((await window.electronAPI.config.get('myWxid')) || '').trim()
    } catch { /* noop */ }
    cacheScopeRef.current = `sns_page:${wxid || SNS_PAGE_CACHE_SCOPE_FALLBACK}`
    return cacheScopeRef.current
  }, [])

  const persistPageCache = useCallback(async (snapshot: SnsPost[]) => {
    if (selected.size > 0 || keyword || dateJump) return
    try {
      const scope = await ensureCacheScope()
      const existing = await window.electronAPI.config.get('snsPageCacheMap')
      const map = existing && typeof existing === 'object' ? { ...(existing as Record<string, unknown>) } : {}
      const cached = (map[scope] as SnsPageCachePayload | undefined) || null
      const postsToStore = snapshot.slice(0, SNS_PAGE_CACHE_POST_LIMIT)
      map[scope] = {
        updatedAt: Date.now(),
        overviewStats: overview || cached?.overviewStats,
        posts: postsToStore,
      }
      await window.electronAPI.config.set('snsPageCacheMap', map)
    } catch {
      /* 缓存失败不影响主流程 */
    }
  }, [selected, keyword, dateJump, overview, ensureCacheScope])

  /** 从页缓存即时恢复上次浏览内容（秒开），随后由真实查询替换 */
  const hydratePageCache = useCallback(async (seq: number): Promise<boolean> => {
    try {
      const scope = await ensureCacheScope()
      const existing = await window.electronAPI.config.get('snsPageCacheMap')
      const map = existing && typeof existing === 'object' ? (existing as Record<string, unknown>) : {}
      if (seq !== requestSeqRef.current || postsRef.current.length || cursorRef.current) return false
      const cached = map[scope] as SnsPageCachePayload | undefined
      if (!cached || typeof cached !== 'object') return false
      if (Date.now() - Number(cached.updatedAt || 0) > SNS_PAGE_CACHE_TTL_MS) return false
      if (cached.overviewStats && typeof cached.overviewStats === 'object') {
        const o = cached.overviewStats as OverviewStats
        setOverview({
          totalPosts: Math.max(0, Number(o.totalPosts) || 0),
          totalFriends: Math.max(0, Number(o.totalFriends) || 0),
          myPosts: typeof o.myPosts === 'number' && o.myPosts >= 0 ? Math.floor(o.myPosts) : null,
        })
      }
      if (Array.isArray(cached.posts)) {
        const valid = (cached.posts as unknown[])
          .filter((raw): raw is SnsPost => !!raw && typeof raw === 'object' && typeof (raw as SnsPost).id === 'string' && typeof (raw as SnsPost).createTime === 'number')
          .slice(0, SNS_PAGE_CACHE_POST_LIMIT)
          .sort((a, b) => b.createTime - a.createTime)
        if (valid.length > 0) {
          setPosts(valid)
          setLastRead(cached.updatedAt)
          setHasMore(false)
          return true
        }
      }
      return false
    } catch {
      return false
    }
  }, [ensureCacheScope])

  // ------------------------------------------------------------------ 概览
  const loadOverview = useCallback(async () => {
    try {
      const r = await window.electronAPI.sns.getExportStats({ allowTimelineFallback: true })
      if (r.success && r.data) setOverview(r.data)
    } catch {
      /* noop */
    }
  }, [])

  // ------------------------------------------------------------------ 作者
  const loadAuthors = useCallback(async () => {
    let hydrated = false
    try {
      const scope = await ensureCacheScope()
      const existing = await window.electronAPI.config.get('snsAuthorCacheMap')
      const map = existing && typeof existing === 'object' ? (existing as Record<string, unknown>) : {}
      const cached = map[scope] as SnsAuthorCachePayload | undefined
      if (
        cached &&
        Date.now() - Number(cached.updatedAt || 0) <= SNS_AUTHOR_CACHE_TTL_MS &&
        Array.isArray(cached.authors) &&
        cached.authors.length > 0
      ) {
        setAuthors(cached.authors)
        hydrated = true
      }
    } catch {
      /* cached author data is optional */
    }
    // 若已从缓存恢复出正确排序的作者列表，保持显示直到真实计数返回，避免首屏闪现未排序的“奇怪联系人”
    if (hydrated) {
      setAuthorsLoading(false)
    } else {
      setAuthorsLoading(true)
    }
    try {
      // 先并发拉取：用户名与计数（计数 preferCache 命中时很快，未命中则需扫描，绝不能先以空计数渲染未排序列表）
      const countsPromise = window.electronAPI.sns.getUserPostCounts({ preferCache: true })
      const usersRes = await window.electronAPI.sns.getSnsUsernames()
      const usernames = usersRes.success ? usersRes.usernames || [] : []
      const enriched: Record<string, { displayName?: string; avatarUrl?: string }> = {}
      if (usernames.length > 0) {
        const enr = await window.electronAPI.chat.enrichSessionsContactInfo(usernames)
        if (enr.success && enr.contacts) Object.assign(enriched, enr.contacts)
      }
      let authorCacheWrite: Promise<void> = Promise.resolve()
      const applyAuthors = (counts: Record<string, number>, hasCounts: boolean) => {
        const list: SnsAuthor[] = usernames
          .filter((u) => enriched[u]?.displayName)
          .map((u) => ({
            username: u,
            displayName: enriched[u]?.displayName || u,
            avatarUrl: enriched[u]?.avatarUrl,
            postCount: typeof counts[u] === 'number' ? counts[u] : undefined,
          }))
          .sort((a, b) => {
            // 有真实计数时严格按发帖数降序；无计数时保持用户名稳定顺序，避免与计数排序结果混淆
            if (hasCounts) return (b.postCount ?? 0) - (a.postCount ?? 0)
            return a.displayName.localeCompare(b.displayName, 'zh-Hans-CN')
          })
        // 仅当拿到真实计数或无缓存兜底时才覆盖首屏；已 hydration 的缓存列表不会被空计数阶段的未排序结果闪掉
        if (hasCounts || !hydrated) {
          setAuthors(list)
        } else if (!hasCounts && !hydrated) {
          // 理论不可达：兜底
          setAuthors(list)
        }
        if (hasCounts) {
          authorCacheWrite = authorCacheWrite.catch(() => undefined).then(async () => {
            try {
              const scope = await ensureCacheScope()
              const existing = await window.electronAPI.config.get('snsAuthorCacheMap')
              const map = existing && typeof existing === 'object' ? { ...(existing as Record<string, unknown>) } : {}
              map[scope] = { updatedAt: Date.now(), authors: list }
              await window.electronAPI.config.set('snsAuthorCacheMap', map)
            } catch {
              /* cache failure does not affect the live sidebar */
            }
          })
        }
      }
      // 等计数就绪后再首次渲染作者列表，保证发布者始终按发帖数正确排序
      try {
        const countsRes = await countsPromise
        if (countsRes.success) {
          applyAuthors(countsRes.counts || {}, true)
        } else {
          // 计数失败时仍按展示名稳定排序，避免空计数导致的“奇怪顺序”
          applyAuthors({}, false)
        }
      } catch {
        applyAuthors({}, false)
      }
    } catch {
      /* noop */
    } finally {
      setAuthorsLoading(false)
    }
  }, [ensureCacheScope])

  // ------------------------------------------------------------------ 时间线
  const fetchChunk = useCallback((limit: number, cursor: TimelineCursor, seq: number, start = dateJump?.start || 0) => {
    const search = commentSearch ? keyword.toLowerCase() : ''
    return readTimelinePage<SnsPost>(
      (size, at) => window.electronAPI.sns.getTimeline(size, at.offset,
        activeUsernames.length ? activeUsernames : undefined, search ? '' : keyword, start, at.end),
      cursor, limit,
      search ? post => (post.contentDesc || '').toLowerCase().includes(search) ||
        !!post.comments?.some(c => (c.content || '').toLowerCase().includes(search)) : undefined,
      () => requestSeqRef.current === seq,
    )
  }, [activeUsernames, keyword, commentSearch, dateJump])

  const loadTimeline = useCallback(async (reset: boolean, initial = false) => {
    if (loadingRef.current && !reset) return
    const cursor = reset ? { end: dateJump?.end || 0, offset: 0 } : cursorRef.current
    if (!cursor) return
    const seq = ++requestSeqRef.current
    loadingRef.current = true
    setFeedLoading(true)
    setFeedError(null)
    try {
      if (initial && !dateJump && !activeUsernames.length && !keyword) {
        await hydratePageCache(seq)
        if (seq !== requestSeqRef.current) return
      }
      const { rows, next } = await fetchChunk(PAGE_SIZE, cursor, seq)
      if (seq !== requestSeqRef.current) return
      const previous = reset ? [] : postsRef.current
      const seen = new Set(previous.map(p => p.id))
      const merged = [...previous, ...rows.filter(p => !seen.has(p.id))]
      if (next && merged.length === previous.length) throw Error('加载中断，请刷新')
      cursorRef.current = next
      setPosts(merged)
      setHasMore(!!next)
      if (reset) {
        setHasNewer(false)
        setLastRead(Date.now())
        void persistPageCache(merged)
      }
    } catch (error) {
      if (seq === requestSeqRef.current) {
        retryRef.current = reset ? 'refresh' : 'more'
        setFeedError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (seq === requestSeqRef.current) {
        loadingRef.current = false
        setFeedLoading(false)
      }
    }
  }, [dateJump, activeUsernames, keyword, fetchChunk, hydratePageCache, persistPageCache])

  // Read the whole gap, including new rows at the old top timestamp.
  const loadNewer = useCallback(async () => {
    const existing = postsRef.current
    if (loadingRef.current || !existing.length) return
    const seq = ++requestSeqRef.current
    loadingRef.current = true
    try {
      const { rows } = await fetchChunk(Infinity, { end: dateJump?.end || 0, offset: 0 }, seq, existing[0].createTime)
      if (seq !== requestSeqRef.current) return
      const known = new Set(existing.map(p => p.id))
      const fresh = rows.filter(p => !known.has(p.id))
      if (fresh.length) {
        const scroller = feedElRef.current
        if (scroller) scrollAdjustmentRef.current = { scrollHeight: scroller.scrollHeight, scrollTop: scroller.scrollTop }
        const merged = [...fresh, ...existing]
        setPosts(merged)
        void persistPageCache(merged)
      }
      setHasNewer(false)
      setLastRead(Date.now())
      setFeedError(null)
    } catch (error) {
      if (seq === requestSeqRef.current) {
        retryRef.current = 'newer'
        setFeedError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (seq === requestSeqRef.current) loadingRef.current = false
    }
  }, [dateJump, fetchChunk, persistPageCache])

  useEffect(() => {
    holdRef.current++
    setPosts([])
    setLastRead(0)
    setHasMore(false)
    setHasNewer(false)
    cursorRef.current = null
    void loadTimeline(true, true)
    return () => {
      requestSeqRef.current++
      loadingRef.current = false
      window.clearTimeout(autoRefreshTimer.current)
      autoRefreshTimer.current = undefined
    }
    // An overview refresh alone must not reset the feed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey])

  /** 把某一行保持在列表顶部的固定偏移处；未测量过的行高会让一次滚动不够准，逐帧校正到稳定。 */
  const holdPosition = (id: string, offset: number) => {
    const hold = ++holdRef.current
    let frames = 0
    let settled = 0
    const step = () => {
      const scroller = feedElRef.current
      const index = postsRef.current.findIndex((post) => post.id === id)
      if (!scroller || index < 0 || hold !== holdRef.current || settled >= 6 || frames++ > 60) return
      const row = scroller.querySelector<HTMLElement>(`[data-index="${index}"]`)
      if (row) {
        const drift = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset
        settled = Math.abs(drift) < 2 ? settled + 1 : 0
        if (settled === 0) scroller.scrollTop += drift
      } else virtuosoRef.current?.scrollToIndex({ index, align: 'start' })
      requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }

  /** 切换「含评论」只增减匹配项：已读范围就地更新，屏幕上的动态保持原位。 */
  const refineComments = useCallback(async () => {
    const existing = postsRef.current
    if (!existing.length) return loadTimeline(true)
    const seq = ++requestSeqRef.current
    loadingRef.current = true
    setFeedLoading(true)
    setFeedError(null)
    try {
      const oldest = existing[existing.length - 1].createTime
      const { rows } = await fetchChunk(Infinity, { end: dateJump?.end || 0, offset: 0 }, seq, oldest)
      if (seq !== requestSeqRef.current) return
      const index = new Map(rows.map((post, at) => [post.id, at]))
      const scroller = feedElRef.current
      const top = scroller?.getBoundingClientRect().top ?? 0
      const anchor = [...(scroller?.querySelectorAll<HTMLElement>('[data-index]') || [])]
        .map((node) => ({ id: postsRef.current[Number(node.dataset.index)]?.id, rect: node.getBoundingClientRect() }))
        .find(({ id, rect }) => id !== undefined && rect.bottom > top && index.has(id))
      cursorRef.current = { end: oldest, offset: rows.filter((post) => post.createTime === oldest).length }
      setPosts(rows)
      setHasMore(true)
      if (anchor) holdPosition(anchor.id!, anchor.rect.top - top)
    } catch (error) {
      if (seq === requestSeqRef.current) {
        retryRef.current = 'refresh'
        setFeedError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (seq === requestSeqRef.current) {
        loadingRef.current = false
        setFeedLoading(false)
      }
    }
  }, [dateJump, fetchChunk, loadTimeline])

  const refinedRef = useRef({ scopeKey, commentSearch })
  useEffect(() => {
    const previous = refinedRef.current
    refinedRef.current = { scopeKey, commentSearch }
    if (previous.scopeKey === scopeKey && previous.commentSearch !== commentSearch) void refineComments()
    // 只响应开关；关键词等其他条件变化由上面的重新读取负责。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, commentSearch])

  const readAntiDeleteState = useCallback(async () => {
    const result = await window.electronAPI.sns.checkBlockDeleteTrigger()
    if (!result.success || typeof result.installed !== 'boolean') {
      throw new Error(result.error || '无法确认防删除状态，请重新检查')
    }
    return result.installed ? 'installed' as const : 'uninstalled' as const
  }, [])

  /** 状态常驻显示在按钮上；只有用户主动操作才弹出提示。 */
  const announceProtection = useCallback((kind: 'ok' | 'info' | 'err', title: string, body?: string) => {
    pushToast(kind, title, body, undefined, { key: 'sns-protection' })
  }, [])

  const refreshAntiDeleteState = useCallback(async (byUser = false) => {
    if (antiDeleteOperationRef.current) return
    antiDeleteOperationRef.current = true
    setAntiDeleteBusy(true)
    try {
      setAntiDelete(await readAntiDeleteState())
    } catch (error) {
      setAntiDelete('unknown')
      if (byUser) announceProtection('err', '无法读取防删除状态', error instanceof Error ? error.message : String(error))
    } finally {
      antiDeleteOperationRef.current = false
      setAntiDeleteBusy(false)
    }
  }, [readAntiDeleteState, announceProtection])

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const result = await window.electronAPI.sns.getProtectionState(accountId)
        if (!active || !result.success) return
        setProtection(result.state)
        if (result.state?.pending) {
          awaitingProtectionRef.current = true
          timer = setTimeout(() => void poll(), 3000)
        } else if (result.state) {
          const verified = await readAntiDeleteState()
          if (!active) return
          setAntiDelete(verified)
          if (awaitingProtectionRef.current) announceProtection('ok', verified === 'installed' ? '防删除已开启' : '防删除已关闭')
          awaitingProtectionRef.current = false
        }
      } catch { /* 按钮会显示为“无法读取”，点击可重试。 */ }
    }
    void poll()
    return () => { active = false; if (timer) clearTimeout(timer) }
  }, [accountId, protection?.requestId, readAntiDeleteState, announceProtection])

  // 首次挂载：先秒开页缓存，再加载真实数据
  useEffect(() => {
    void loadOverview()
    void loadAuthors()
    void refreshAntiDeleteState()
    void window.electronAPI.sns.getCacheMigrationStatus().then((r) => {
      if (r.success) setMigration({ needed: r.needed, inProgress: r.inProgress, totalFiles: r.totalFiles || 0, items: r.items || [] })
      const task = liveTask(LIVE_TASK.snsCacheMigration).getState()
      if (task.status === 'done' || task.status === 'failed') {
        liveTask(LIVE_TASK.snsCacheMigration).reset()
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadOverview, loadAuthors, refreshAntiDeleteState])

  // 前置合并后修正滚动位置（新内容插入列表顶部导致视口下移）
  useLayoutEffect(() => {
    const snapshot = scrollAdjustmentRef.current
    if (snapshot && feedElRef.current) {
      const el = feedElRef.current
      const addedHeight = el.scrollHeight - snapshot.scrollHeight
      if (addedHeight > 0) {
        el.scrollTop = snapshot.scrollTop + addedHeight
      }
      scrollAdjustmentRef.current = null
    }
  }, [posts])

  // ------------------------------------------------------------------ 新动态
  const checkNewer = useCallback(async () => {
    if (document.hidden || loadingRef.current || feedError || !postsRef.current.length || autoRefreshTimer.current != null) return
    const seq = requestSeqRef.current
    try {
      const top = postsRef.current[0]
      const { rows } = await fetchChunk(PAGE_SIZE, { end: dateJump?.end || 0, offset: 0 }, seq, top.createTime)
      if (seq !== requestSeqRef.current || !rows.some(p => !postsRef.current.some(old => old.id === p.id))) return
      setHasNewer(true)
      autoRefreshTimer.current = window.setTimeout(() => {
        autoRefreshTimer.current = undefined
        if (seq === requestSeqRef.current && !document.hidden) void loadNewer()
      }, 1500)
    } catch { /* Keep the last successful feed on a background poll failure. */ }
  }, [dateJump, feedError, fetchChunk, loadNewer])

  useEffect(() => {
    const timer = window.setInterval(() => void checkNewer(), 15000)
    const onFocus = () => void checkNewer()
    window.addEventListener('focus', onFocus)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [checkNewer])

  // ------------------------------------------------------------------ 时间跳转
  const loadJumpDateCounts = useCallback(async (monthDate: Date) => {
    const revision = ++calendarRevision.current
    setCalendarFailed(false)
    const monthKey = `${monthDate.getFullYear()}-${monthDate.getMonth() + 1}`
    const cached = jumpDateCountsCacheRef.current.get(monthKey)
    if (cached) {
      setJumpDateCountsLoading(false)
      setJumpDateCounts(cached)
      return
    }
    setJumpDateCountsLoading(true)
    setJumpDateCounts({})
    try {
      const year = monthDate.getFullYear()
      const month = monthDate.getMonth()
      const startTs = Math.floor(new Date(year, month, 1).getTime() / 1000)
      const endTs = Math.floor(new Date(year, month + 1, 1).getTime() / 1000) - 1
      const counts: Record<string, number> = {}
      let offset = 0
      const seen = new Set<string>()
      for (;;) {
        const res = await window.electronAPI.sns.getTimeline(200, offset, undefined, '', startTs, endTs)
        if (revision !== calendarRevision.current) return
        if (!res.success || !res.timeline) throw Error('日历加载失败')
        const before = seen.size
        for (const p of res.timeline) {
          if (seen.has(p.id)) continue
          seen.add(p.id)
          const key = toDayKey(p.createTime)
          counts[key] = (counts[key] || 0) + 1
        }
        if (res.timeline.length < 200) break
        if (before === seen.size) throw Error('日期加载失败，请重试')
        offset += res.timeline.length
      }
      jumpDateCountsCacheRef.current.set(monthKey, counts)
      if (jumpDateCountsCacheRef.current.size > 24) {
        const oldestKey = jumpDateCountsCacheRef.current.keys().next().value as string | undefined
        if (oldestKey) jumpDateCountsCacheRef.current.delete(oldestKey)
      }
      setJumpDateCounts(counts)
    } catch {
      if (revision === calendarRevision.current) setCalendarFailed(true)
    } finally {
      if (revision === calendarRevision.current) setJumpDateCountsLoading(false)
    }
  }, [])

  const openJumpPopover = useCallback(() => {
    const nextDate = dateJump ? new Date(dateJump.start * 1000) : new Date()
    setJumpPopoverDate(nextDate)
    void loadJumpDateCounts(nextDate)
    setShowJumpPopover((prev) => !prev)
  }, [dateJump, loadJumpDateCounts])

  const jumpToDate = useCallback((day: Date) => {
    const start = Math.floor(new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime() / 1000)
    const end = Math.floor(new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime() / 1000) - 1
    setDateJump({ start, end })
    setShowJumpPopover(false)
  }, [])

  const shiftJumpMonth = useCallback(
    (delta: number) => {
      const next = new Date(jumpPopoverDate.getFullYear(), jumpPopoverDate.getMonth() + delta, 1)
      setJumpPopoverDate(next)
      void loadJumpDateCounts(next)
    },
    [jumpPopoverDate, loadJumpDateCounts],
  )

  const jumpCalendarDays = useMemo(() => {
    const year = jumpPopoverDate.getFullYear()
    const month = jumpPopoverDate.getMonth()
    const firstWeekday = new Date(year, month, 1).getDay()
    const daysInMonth = new Date(year, month + 1, 0).getDate()
    const cells: Array<Date | null> = []
    for (let i = 0; i < firstWeekday; i += 1) cells.push(null)
    for (let d = 1; d <= daysInMonth; d += 1) cells.push(new Date(year, month, d))
    return cells
  }, [jumpPopoverDate])

  // ------------------------------------------------------------------ 交互
  const toggleAuthor = (username: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(username)) next.delete(username)
      else next.add(username)
      return next
    })
  }

  const composingRef = useRef(false)
  useEffect(() => {
    if (composingRef.current) return
    const timer = window.setTimeout(() => setKeyword(keywordDraft.trim()), 400)
    return () => window.clearTimeout(timer)
  }, [keywordDraft])

  const clearFilters = () => {
    setSelected(new Set())
    setKeyword('')
    setKeywordDraft('')
    setSearchComments(false)
    setDateJump(null)
  }

  const toggleAntiDelete = async () => {
    if (antiDeleteOperationRef.current) return
    if (antiDelete === 'unknown' && !protection?.pending) {
      await refreshAntiDeleteState(true)
      return
    }
    const enabling = protection?.pending ? !protection.desired : antiDelete !== 'installed'
    antiDeleteOperationRef.current = true
    setAntiDeleteBusy(true)
    try {
      const result = enabling
        ? await window.electronAPI.sns.installBlockDeleteTrigger(accountId)
        : await window.electronAPI.sns.uninstallBlockDeleteTrigger(accountId)
      if (!result.success) throw new Error(result.error || '请稍后重试')
      if (result.pending) {
        const queued = await window.electronAPI.sns.getProtectionState(accountId)
        setProtection(queued.state)
        announceProtection('info', `退出微信后将自动${enabling ? '开启' : '关闭'}防删除`, '微信运行时无法修改数据库，无需再次点击。')
        return
      }
      const verified = await readAntiDeleteState()
      setAntiDelete(verified)
      if ((verified === 'installed') !== enabling) throw new Error('设置没有生效，请重试')
      announceProtection('ok', enabling ? '防删除已开启' : '防删除已关闭', enabling ? '好友删除的动态会继续保留在本机。' : undefined)
    } catch (error) {
      setAntiDelete(await readAntiDeleteState().catch(() => 'unknown' as const))
      announceProtection('err', `防删除${enabling ? '开启' : '关闭'}失败`, error instanceof Error ? error.message : String(error))
    } finally {
      antiDeleteOperationRef.current = false
      setAntiDeleteBusy(false)
    }
  }

  useEffect(() => {
    if (migrationTask.status !== 'done') return
    setMigration(null)
  }, [migrationTask.status, migrationTask.finishedAt])

  const startMigration = async () => {
    const task = liveTask(LIVE_TASK.snsCacheMigration)
    if (task.getState().status === 'running') return
    task.start('正在准备…')
    task.update({
      status: 'running',
      stage: 'copying',
      detail: { current: 0, total: migration?.totalFiles || 0 },
    })
    let off: (() => void) | undefined
    try {
      off = window.electronAPI.sns.onCacheMigrationProgress((p) => {
        const current = Math.max(0, Number(p?.current) || 0)
        const total = Math.max(0, Number(p?.total) || 0)
        task.update({
          status: 'running',
          stage: String(p?.phase || 'copying'),
          progress: total > 0 ? (current / total) * 100 : 0,
          message: String(p?.message || p?.status || ''),
          detail: { current, total },
        })
      })
      const r = await window.electronAPI.sns.startCacheMigration()
      if (r.success) {
        task.update({ status: 'done', progress: 100, message: '' })
      } else {
        const message = r.error || '整理失败'
        task.update({ status: 'failed', error: message, message })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const text = message || '整理失败'
      task.update({ status: 'failed', error: text, message: text })
    } finally {
      off?.()
    }
  }

  const handleRefresh = async () => {
    if (refreshSpin) return
    calendarRevision.current++
    jumpDateCountsCacheRef.current.clear()
    if (showJumpPopover) void loadJumpDateCounts(jumpPopoverDate)
    setRefreshSpin(true)
    try {
      await Promise.all([loadTimeline(true), loadOverview(), loadAuthors()])
    } finally {
      window.setTimeout(() => setRefreshSpin(false), 300)
    }
  }

  const handleDeletePost = useCallback((postId: string) => {
    setPosts((prev) => prev.filter((p) => p.id !== postId))
    loadOverview().catch(() => undefined)
  }, [loadOverview])

  const handlePostDelete = useCallback((postId: string, _username: string) => {
    calendarRevision.current++
    jumpDateCountsCacheRef.current.clear()
    handleDeletePost(postId)
  }, [handleDeletePost])

  const handleOpenAuthor = useCallback(
    (p: SnsPost) => {
      const author = authors.find((a) => a.username === p.username) || {
        username: p.username,
        displayName: p.nickname,
        avatarUrl: p.avatarUrl,
      }
      setAuthorDialog(author)
    },
    [authors],
  )

  useEscape(() => setDebugPost(null), !!debugPost)
  useEscape(() => setShowJumpPopover(false), showJumpPopover)

  // 日历弹层点外面就关。原来只能点同一个按钮切回来或按 Esc，用户点了别处
  // 以为关掉了，结果它一直盖在列表上——「弹窗关不掉」的来源之一。
  useEffect(() => {
    if (!showJumpPopover) return
    const onDown = (e: MouseEvent) => {
      const node = e.target as Node
      // 浮层渲染在 body 下（不在 jumpPopoverRef 内），两处都要看
      if (jumpPopoverRef.current?.contains(node)) return
      if ((node as HTMLElement).closest?.('.sns-calendar-layer')) return
      if (dateAnchorRef.current?.contains(node)) return
      setShowJumpPopover(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [showJumpPopover])

  /**
   * 发布者列表改成虚拟滚动（实测这里是本页最大的一笔开销：229 行 + 164 张头像
   * 一次性挂上去，切页那一帧 212.7ms、3 个 long task 共 413ms）。
   *
   * 但侧栏是**按内容收缩**的（`.sns-sidebar { align-self: start; max-height: 100% }`，
   * 见 v09.scss：只有 5 个发布者时不该顶出一大片空卡片）。虚拟滚动的滚动盒必须要
   * 一个**确定的高度**，而虚拟滚动下"内容高度"读不出来 —— 行是绝对定位的，容器会
   * 自己塌成 4px（实测过）。所以这里按数据算想要的高度，再用实测的可用空间封顶：
   * 短列表照旧收缩，长列表封顶后自己滚。
   */
  const authorListRef = useRef<HTMLDivElement | null>(null)
  const sidebarRef = useRef<HTMLElement | null>(null)
  const [authorListHeight, setAuthorListHeight] = useState<number | null>(null)

  useLayoutEffect(() => {
    const row = sidebarRef.current?.parentElement
    const list = authorListRef.current
    if (!row || !list) return
    const measure = () => {
      const bottom = row.getBoundingClientRect().bottom
      const space = Math.floor(bottom - list.getBoundingClientRect().top - 9)
      setAuthorListHeight(Math.min(visibleAuthors.length * AUTHOR_ROW, Math.max(AUTHOR_ROW * 4, space)))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(row)
    return () => ro.disconnect()
  }, [authorsLoading, visibleAuthors.length])

  const exportAuthors = useMemo(() => authors.map((a) => ({ id: a.username, label: a.displayName, avatarUrl: a.avatarUrl, count: a.postCount })), [authors])

  const filtered = selected.size > 0 || !!keyword || !!dateJump
  // Virtuoso 头尾部件
  const snsVirtuosoComponents = useMemo(
    () => ({
      Header: () => (
        <>
          {hasNewer && (
            <button type="button" className="sns-newer-pill" onClick={() => void loadNewer()}>
              <RefreshCw size={13} />
              有新动态
            </button>
          )}
        </>
      ),
      Footer: () => (
        <div className="sns-feed-sentinel">
          {feedLoading && (
            <div className="wp-loading">
              <Loader2 className="spin" size={16} />
              正在加载…
            </div>
          )}
          {!feedLoading && !hasMore && posts.length > 0 && <div className="sns-feed-end">已显示全部 {posts.length} 条</div>}
        </div>
      ),
    }),
    [hasNewer, feedLoading, hasMore, posts.length, loadNewer],
  )

  const renderPostItem = useCallback(
    (index: number, post: SnsPost) => (
      <SnsPostItem
        key={post.id}
        post={post}
        onPreview={(mediaIndex) => setPreview(snsPreviewId(post.id, mediaIndex))}
        onPreviewImage={(src) => setPreview({ id: src, src, isVideo: false })}
        onPoster={onPoster}
        onDebug={setDebugPost}
        onDelete={handlePostDelete}
        onOpenAuthorPosts={handleOpenAuthor}
      />
    ),
    [handlePostDelete, handleOpenAuthor, onPoster],
  )

  return (
    <div className="v09-page sns-page">
      {/* 缓存迁移提示 */}
      {migration?.needed && !migration.inProgress && (
        <div className="sns-migration-banner">
          <RefreshCw size={14} />
          <span>
            发现旧版本留下的朋友圈图片缓存（{migration.totalFiles} 个文件）。整理后图片加载更快。
          </span>
          <button className="ghost-btn" disabled={migrationBusy} onClick={() => void startMigration()}>
            {migrationBusy ? '正在整理…' : '立即整理'}
          </button>
        </div>
      )}
      {migrationProgress && (
        <div className="sns-migration-banner">
          <Loader2 className={migrationBusy ? 'spin' : ''} size={14} />
          <span>{migrationProgress.status}</span>
          {migrationBusy && migrationProgress.total > 0 && (
            <div className="progress-track migration-track">
              <div
                className="progress-fill"
                style={{ width: `${Math.min(100, (migrationProgress.current / migrationProgress.total) * 100)}%` }}
              />
            </div>
          )}
        </div>
      )}

      <div className="sns-topbar">
        <dl className="sns-stats">
          <div><dt>动态</dt><dd><CountUp value={overview?.totalPosts ?? 0} /></dd></div>
          <div><dt>好友</dt><dd><CountUp value={overview?.totalFriends ?? 0} /></dd></div>
          {overview?.myPosts != null && <div><dt>我发布的</dt><dd><CountUp value={overview.myPosts} /></dd></div>}
        </dl>
        <button
          type="button"
          className="chip sns-protection"
          data-state={antiDelete}
          disabled={antiDeleteBusy}
          aria-pressed={antiDelete === 'unknown' ? undefined : antiDelete === 'installed'}
          aria-busy={antiDeleteBusy}
          data-sns-anti-delete
          onClick={() => void toggleAntiDelete()}
          title={antiDelete === 'unknown' ? '点击重新读取' : antiDelete === 'installed' ? '好友删除的动态会继续保留在本机。点击关闭。' : '开启后，好友删除的动态会继续保留在本机。'}
        >
          {antiDeleteBusy ? <Loader2 size={14} className="spin" /> : antiDelete === 'installed' ? <ShieldCheck size={14} /> : <ShieldOff size={14} />}
          {antiDeleteBusy ? '正在检查防删除' : protection?.pending ? `退出微信后${protection.desired ? '开启' : '关闭'}防删除` : antiDelete === 'installed' ? '防删除已开启' : antiDelete === 'uninstalled' ? '防删除已关闭' : '无法读取防删除状态'}
        </button>
        <button type="button" className="ghost-btn" onClick={() => void handleRefresh()} title={lastRead > 0 ? `上次读取 ${formatTimeOfDay(lastRead)}` : '重新读取动态'}>
          <RefreshCw size={14} className={refreshSpin ? 'spin' : ''} />
          刷新
        </button>
        <button type="button" className="primary-btn" aria-haspopup="dialog" onClick={() => setExportOpen(true)}>
          <Download size={14} />
          导出
        </button>
      </div>

      <div className="sns-main">
        <aside className="sns-sidebar" ref={sidebarRef} aria-label="筛选动态">
          <label className="ui-search">
            <Search size={14} aria-hidden="true" />
            <input
              value={keywordDraft}
              placeholder="搜索动态"
              aria-label="搜索动态"
              onChange={(e) => setKeywordDraft(e.target.value)}
              onCompositionStart={() => { composingRef.current = true }}
              onCompositionEnd={(e) => { composingRef.current = false; setKeyword(e.currentTarget.value.trim()) }}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) setKeyword(keywordDraft.trim()) }}
            />
            {keywordDraft && <button type="button" title="清除" aria-label="清除搜索" onClick={() => { setKeyword(''); setKeywordDraft('') }}><X size={13} /></button>}
          </label>
          <div className="sns-filter-row">
            <button ref={dateAnchorRef} type="button" className="sns-date-btn" data-active={!!dateJump} aria-expanded={showJumpPopover} onClick={openJumpPopover}>
              <CalendarDays size={14} />
              <span>{dateJump ? new Date(dateJump.start * 1000).toLocaleDateString('zh-CN') : '全部日期'}</span>
              <ChevronDown size={13} />
            </button>
            <label className="check-row" title="搜索时同时匹配评论内容">
              <input type="checkbox" checked={searchComments} onChange={(e) => setSearchComments(e.target.checked)} />
              含评论
            </label>
          </div>
          {/* 日历渲染到 body 下：侧栏是 overflow: hidden 的卡片，会把文档流里的弹层裁掉。 */}
          <FloatingLayer anchor={dateAnchorRef} open={showJumpPopover} placement="bottom-start" gap={6} width={252} minHeight={220} className="sns-calendar-layer">
            <div className="sns-calendar-popover" ref={jumpPopoverRef}>
              <div className="sns-calendar-head">
                <button type="button" className="icon-btn-ghost" onClick={() => shiftJumpMonth(-1)} title="上个月" aria-label="上个月"><ChevronLeft size={15} /></button>
                <span className="sns-calendar-title">{jumpPopoverDate.getFullYear()}年{jumpPopoverDate.getMonth() + 1}月</span>
                <button type="button" className="icon-btn-ghost" onClick={() => shiftJumpMonth(1)} title="下个月" aria-label="下个月"
                  disabled={new Date(jumpPopoverDate.getFullYear(), jumpPopoverDate.getMonth() + 1, 1) > new Date()}><ChevronRight size={15} /></button>
              </div>
              <div className="sns-calendar-grid" data-ready={!jumpDateCountsLoading && !calendarFailed}>
                {['日', '一', '二', '三', '四', '五', '六'].map((w) => <span key={w} className="sns-calendar-weekday">{w}</span>)}
                {jumpCalendarDays.map((day, idx) => {
                  if (!day) return <span key={idx} />
                  const count = jumpDateCounts[toDayKey(day.getTime() / 1000)] || 0
                  return (
                    <button key={idx} type="button" className="sns-calendar-day" data-has={count > 0} title={count > 0 ? `${count} 条动态` : undefined}
                      data-active={!!dateJump && toDayKey(dateJump.start) === toDayKey(day.getTime() / 1000)} onClick={() => jumpToDate(day)}>
                      {day.getDate()}
                    </button>
                  )
                })}
              </div>
              <div className="sns-calendar-foot">
                {calendarFailed ? <button type="button" className="chip" onClick={() => void loadJumpDateCounts(jumpPopoverDate)}>读取失败，点击重试</button>
                  : jumpDateCountsLoading ? <span><Loader2 size={12} className="spin" /> 正在统计</span>
                    : <span>高亮日期有动态</span>}
                {dateJump && <button type="button" className="chip" onClick={() => { setDateJump(null); setShowJumpPopover(false) }}>全部日期</button>}
              </div>
            </div>
          </FloatingLayer>

          <div className="sns-author-head">
            <h3>发布者</h3>
            <span className="sns-author-total">{selected.size > 0 ? `已选 ${selected.size}` : authors.length || ''}</span>
            {selected.size > 0 && <button type="button" className="ui-link" onClick={() => setSelected(new Set())}>清除</button>}
          </div>
          <label className="ui-search">
            <Search size={14} aria-hidden="true" />
            <input value={authorSearch} placeholder="搜索发布者" aria-label="搜索发布者" spellCheck={false} onChange={(e) => setAuthorSearch(e.target.value)} />
            {authorSearch && <button type="button" title="清除" aria-label="清除发布者搜索" onClick={() => setAuthorSearch('')}><X size={13} /></button>}
          </label>

          {authorsLoading ? <div className="wp-loading"><Loader2 size={14} className="spin" />正在读取发布者…</div>
            : visibleAuthors.length === 0 ? <p className="wp-empty">{authors.length ? '没有匹配的发布者' : '没有找到朋友圈数据。请确认微信已登录，再点击“刷新”。'}</p>
              : (
                /* 必须虚拟滚动：全量渲染 200+ 行与头像曾使切页卡顿 400 ms 以上。 */
                <div ref={authorListRef}>
                  <Virtuoso
                    className="sns-author-list"
                    style={{ height: `${authorListHeight ?? AUTHOR_ROW * 4}px` }}
                    data={visibleAuthors}
                    computeItemKey={(_, a) => a.username}
                    defaultItemHeight={AUTHOR_ROW}
                    fixedItemHeight={AUTHOR_ROW}
                    increaseViewportBy={{ top: 200, bottom: 400 }}
                    itemContent={(_, a) => (
                      <button type="button" className="sns-author" aria-pressed={selected.has(a.username)} onClick={() => toggleAuthor(a.username)}>
                        <Avatar username={a.username} src={a.avatarUrl} name={a.displayName} size={22} shape="circle" />
                        <span className="sns-author-name" translate="no">{a.displayName}</span>
                        <span className="sns-author-count">{a.postCount ?? ''}</span>
                      </button>
                    )}
                  />
                </div>
              )}
        </aside>

        {/* 动态流（虚拟滚动：长列表仅渲染可视区域，显著降低 DOM 与内存占用） */}
        <div className="sns-feed" onWheel={() => { holdRef.current++ }} onPointerDown={() => { holdRef.current++ }}>
          {filtered && (
            <div className="sns-filter-summary">
              {[...selected].slice(0, 3).map((id) => (
                <button key={id} type="button" className="chip" onClick={() => toggleAuthor(id)} title="移除此发布者">
                  <span translate="no">{authors.find((a) => a.username === id)?.displayName || id}</span><X size={12} />
                </button>
              ))}
              {selected.size > 3 && <span>等 {selected.size} 位发布者</span>}
              {keyword && <button type="button" className="chip" onClick={() => { setKeyword(''); setKeywordDraft('') }} title="清除关键词"><Search size={12} /><span translate="no">{keyword}</span><X size={12} /></button>}
              {dateJump && <button type="button" className="chip" onClick={() => setDateJump(null)} title="清除日期"><CalendarDays size={12} />{new Date(dateJump.start * 1000).toLocaleDateString('zh-CN')}<X size={12} /></button>}
              <button type="button" className="ui-link" onClick={clearFilters}>清除全部筛选</button>
            </div>
          )}
          {feedError && <div className="wp-error" role="alert">
            <span>{posts.length ? '更新失败，当前显示上次读取的动态。' : '无法读取朋友圈。'}</span><span>{feedError}</span>
            <button className="chip" type="button" onClick={() => void (retryRef.current === 'newer' ? loadNewer() : loadTimeline(retryRef.current === 'refresh'))}>重试</button>
          </div>}
          {posts.length === 0 && !feedLoading && !feedError && (
            <EmptyState
              icon={Images}
              title={filtered ? '没有符合条件的动态' : '还没有朋友圈数据'}
              hint={filtered ? '可以更换关键词、日期或发布者。' : '请先在微信中打开一次朋友圈，再点击“刷新”。'}
            />
          )}

          {posts.length > 0 && (
            <Virtuoso
              ref={virtuosoRef}
              className="sns-feed-scroll"
              data={posts}
              computeItemKey={(_, post) => post.id}
              itemContent={renderPostItem}
              components={snsVirtuosoComponents}
              endReached={() => {
                if (hasMore && !feedError && !loadingRef.current) void loadTimeline(false)
              }}
              scrollerRef={(ref) => {
                feedElRef.current = ref instanceof HTMLElement ? ref : null
              }}
              defaultItemHeight={240}
              increaseViewportBy={{ top: 300, bottom: 600 }}
              overscan={{ main: 1000, reverse: 500 }}
            />
          )}

          {posts.length > 30 && (
            <button
              className="sns-back-top"
              title="回到顶部"
              onClick={() => feedElRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
            >
              <ArrowUp size={16} />
            </button>
          )}
        </div>
      </div>

      {/* 弹层 */}
      <SnsExportDialog
        open={exportOpen}
        authors={exportAuthors}
        authorsLoading={authorsLoading}
        usernames={activeUsernames.length > 0 ? activeUsernames : undefined}
        keyword={keyword || undefined}
        onClose={() => setExportOpen(false)}
        onDone={(summary) => setOverview((prev) => (prev ? { ...prev, totalPosts: prev.totalPosts } : prev))}
      />

      {authorDialog && (
        <ContactSnsTimelineDialog
          open
          username={authorDialog.username}
          displayName={authorDialog.displayName}
          avatarUrl={authorDialog.avatarUrl}
          onClose={() => setAuthorDialog(null)}
        />
      )}

      {debugPost && (
        <div className="wp-overlay" onClick={() => setDebugPost(null)}>
          <div className="wp-dialog debug-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="wp-dialog-head">
              <h3>原始数据</h3>
              <button className="icon-btn-ghost" onClick={() => setDebugPost(null)}>
                <X size={16} />
              </button>
            </div>
            <pre className="debug-pre">{debugPost.rawXml || JSON.stringify(debugPost, null, 2)}</pre>
          </div>
        </div>
      )}

      {previewIndex >= 0 && previewItems[previewIndex] && (
        <SnsPreviewLightbox
          items={previewItems}
          index={previewIndex}
          onClose={() => setPreview(null)}
          onNavigate={(i) => setPreview(previewItems[i].id)}
          onNearEnd={() => { if (typeof preview === 'string' && hasMore && !feedError && !loadingRef.current) void loadTimeline(false) }}
        />
      )}
    </div>
  )
}
