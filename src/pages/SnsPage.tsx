import { pushToast } from '../components/ui/ToastStack'
import { readTimelinePage, type TimelineCursor } from '../utils/snsPagination'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  CalendarDays,
  CheckSquare,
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
  Trash2,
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
import FloatingLayer from '../components/ui/FloatingLayer'
import { EmptyState } from '../components/EmptyState'
import { isSnsVideoUrl } from '../utils/snsParse'
import { useLiveTask } from '../hooks/useLiveTask'
import { LIVE_TASK, liveTask } from '../utils/liveTask'

const PAGE_SIZE = 20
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
  const setAntiDeleteFeedback = useCallback((value: { error: boolean; message: string } | null) => {
    if (value) pushToast(value.error ? 'err' : 'info', value.message, undefined, undefined, { key: 'sns-protection' })
  }, [])
  const antiDeleteOperationRef = useRef(false)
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
              ? migrationTask.error || migrationTask.message || '迁移失败'
              : migrationTask.message || '准备迁移…',
        }
      : null
  const [exportOpen, setExportOpen] = useState(false)
  const [authorDialog, setAuthorDialog] = useState<SnsAuthor | null>(null)
  const [debugPost, setDebugPost] = useState<SnsPost | null>(null)
  const [previewItems, setPreviewItems] = useState<Array<{ src: string; isVideo?: boolean }>>([])
  const [previewIndex, setPreviewIndex] = useState(-1)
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
  /** 日历浮层的锚点：`.sns-sidebar-date` 是侧栏里那一刻的定位基准 */
  const dateAnchorRef = useRef<HTMLDivElement | null>(null)
  const virtuosoRef = useRef<VirtuosoHandle | null>(null)
  const loadingRef = useRef(false)
  const cursorRef = useRef<TimelineCursor | null>(null)
  const [lastRead, setLastRead] = useState(0)
  const retryRef = useRef<'refresh' | 'more' | 'newer'>('refresh')
  const requestSeqRef = useRef(0)
  const scrollAdjustmentRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  const autoRefreshTimer = useRef<number | undefined>(undefined)
  // 媒体解密产物注册表：postId:mediaIndex → 本地可显示地址（灯箱复用）
  const previewSrcsRef = useRef<Map<string, { src: string; isVideo?: boolean }>>(new Map())
  // 时间跳转月份计数缓存（monthKey → 日期计数）
  const jumpDateCountsCacheRef = useRef<Map<string, Record<string, number>>>(new Map())
  // 朋友圈页缓存作用域（按账号隔离）
  const cacheScopeRef = useRef<string | null>(null)
  const feedElRef = useRef<HTMLElement | null>(null)

  const activeUsernames = useMemo(() => Array.from(selected), [selected])
  const scopeKey = useMemo(
    () => `${activeUsernames.join(',')}|${keyword}|${searchComments ? 'c' : ''}|${dateJump ? `${dateJump.start}-${dateJump.end}` : ''}`,
    [activeUsernames, keyword, searchComments, dateJump],
  )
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
    const search = searchComments && keyword ? keyword.toLowerCase() : ''
    return readTimelinePage<SnsPost>(
      (size, at) => window.electronAPI.sns.getTimeline(size, at.offset,
        activeUsernames.length ? activeUsernames : undefined, search ? '' : keyword, start, at.end),
      cursor, limit,
      search ? post => (post.contentDesc || '').toLowerCase().includes(search) ||
        !!post.comments?.some(c => (c.content || '').toLowerCase().includes(search)) : undefined,
      () => requestSeqRef.current === seq,
    )
  }, [activeUsernames, keyword, searchComments, dateJump])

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
      if (next && merged.length === previous.length) throw Error('分页未推进，请刷新动态流')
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

  const readAntiDeleteState = useCallback(async () => {
    const result = await window.electronAPI.sns.checkBlockDeleteTrigger()
    if (!result.success || typeof result.installed !== 'boolean') {
      throw new Error(result.error || '无法确认防删除状态，请重新检查')
    }
    return result.installed ? 'installed' as const : 'uninstalled' as const
  }, [])

  const refreshAntiDeleteState = useCallback(async () => {
    if (antiDeleteOperationRef.current) return
    antiDeleteOperationRef.current = true
    setAntiDeleteBusy(true)
    setAntiDeleteFeedback(null)
    try {
      setAntiDelete(await readAntiDeleteState())
    } catch (error) {
      setAntiDelete('unknown')
      setAntiDeleteFeedback({ error: true, message: `检查防删除状态失败：${error instanceof Error ? error.message : String(error)}` })
    } finally {
      antiDeleteOperationRef.current = false
      setAntiDeleteBusy(false)
    }
  }, [readAntiDeleteState])

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const result = await window.electronAPI.sns.getProtectionState(accountId)
        if (!active) return
        if (!result.success) throw new Error(result.error || '账号已改变')
        setProtection(result.state)
        if (result.state?.pending) {
          setAntiDeleteFeedback({ error: Boolean(result.state.error), message: result.state.error
            ? `自动设置暂未完成：${result.state.error}；将稍后重试。`
            : `已安排${result.state.desired ? '开启' : '关闭'}防删除；退出微信后会自动备份并应用，无需再次点击。` })
          timer = setTimeout(() => void poll(), 3000)
        } else if (result.state) {
          const verified = await readAntiDeleteState()
          if (!active) return
          setAntiDelete(verified)
          setAntiDeleteFeedback({ error: false, message: verified === 'installed' ? '防删除已开启，当前状态已确认' : '防删除已关闭，当前状态已确认' })
        }
      } catch (error) { if (active) setAntiDeleteFeedback({ error: true, message: `读取自动保护状态失败：${String(error)}` }) }
    }
    void poll()
    return () => { active = false; if (timer) clearTimeout(timer) }
  }, [accountId, protection?.requestId, readAntiDeleteState])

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
        if (before === seen.size) throw Error('日历分页未前进')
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

  const applyKeyword = () => {
    setKeyword(keywordDraft.trim())
  }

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
      await refreshAntiDeleteState()
      return
    }
    const enabling = protection?.pending ? !protection.desired : antiDelete !== 'installed'
    antiDeleteOperationRef.current = true
    setAntiDeleteBusy(true)
    setAntiDeleteFeedback(null)
    let operationApplied = false
    try {
      const result = enabling
        ? await window.electronAPI.sns.installBlockDeleteTrigger(accountId)
        : await window.electronAPI.sns.uninstallBlockDeleteTrigger(accountId)
      if (!result.success) throw new Error(result.error || '操作失败，请重试')
      if (result.pending) {
        const queued = await window.electronAPI.sns.getProtectionState(accountId)
        setProtection(queued.state)
        setAntiDeleteFeedback({ error: false, message: `已安排${enabling ? '开启' : '关闭'}防删除；退出微信后会自动备份并应用，无需再次点击。` })
        return
      }
      operationApplied = true
      const verified = await readAntiDeleteState()
      setAntiDelete(verified)
      if ((verified === 'installed') !== enabling) {
        setAntiDeleteFeedback({ error: true, message: '操作后的防删除状态未改变，请重试' })
      } else {
        setAntiDeleteFeedback({ error: false, message: enabling ? '防删除已开启，当前状态已确认' : '防删除已关闭，当前状态已确认' })
      }
    } catch (error) {
      setAntiDelete('unknown')
      const reason = error instanceof Error ? error.message : String(error)
      const outcome = operationApplied ? '防删除操作已完成，但状态确认失败' : `${enabling ? '开启' : '关闭'}防删除失败`
      setAntiDeleteFeedback({ error: true, message: `${outcome}：${reason}。点击上方按钮重新检查状态。` })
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
    task.start('准备迁移…')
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
        const message = r.error || '迁移失败'
        task.update({ status: 'failed', error: message, message })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const text = message || '迁移失败'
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

  // 预览：构建跨帖媒体列表并定位（稳定回调，配合 React.memo 减少重渲染）
  const handlePreviewPost = useCallback((post: SnsPost, src: string, isVideo?: boolean, _live?: string, mediaIndex?: number) => {
    if (typeof mediaIndex === 'number') {
      // 记录该条媒体的解密产物（全图本地文件/视频本地文件）：
      // 灯箱必须用解密后的本地地址，否则直接加载 CDN 密文 URL → 无法显示
      if (src) previewSrcsRef.current.set(`${post.id}:${mediaIndex}`, { src, isVideo })
      const list = postsRef.current
      let base = 0
      for (const p of list) {
        if (p.id === post.id) break
        base += p.media.length
      }
      const allItems: Array<{ src: string; isVideo?: boolean }> = []
      // 注册表键是「post.id + 该帖内媒体下标」，重建时必须用同款键查询；
      // 此前误用全局下标，第一帖之后的媒体全部查不到本地解密产物，
      // 灯箱退回原始 CDN 密文 URL → 图片无法查看
      for (const p of list) {
        p.media.forEach((m, mediaIdx) => {
          const known = previewSrcsRef.current.get(`${p.id}:${mediaIdx}`)
          allItems.push({
            src: known?.src || m.thumb || m.url,
            isVideo: known?.isVideo ?? isSnsVideoUrl(m.url),
          })
        })
      }
      setPreviewItems(allItems)
      setPreviewIndex(base + mediaIndex)
    } else {
      setPreviewItems([{ src, isVideo }])
      setPreviewIndex(0)
    }
  }, [])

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
      if ((node as HTMLElement).closest?.('.sns-sidebar-date')) return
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
  const SNS_AUTHOR_ROW_STRIDE = 38 // .sns-author 36px + .sns-author-row 的 2px 行距
  const sidebarRef = useRef<HTMLElement | null>(null)
  const [authorListHeight, setAuthorListHeight] = useState<number | null>(null)

  useLayoutEffect(() => {
    const aside = sidebarRef.current
    if (!aside || authorsLoading || visibleAuthors.length === 0) return
    const measure = () => {
      const rowH = aside.parentElement?.clientHeight ?? 0
      if (rowH <= 0) return
      let used = 0
      for (const child of Array.from(aside.children)) {
        if (child.classList.contains('sns-side-block-grow')) continue
        used += (child as HTMLElement).offsetHeight
      }
      const cs = getComputedStyle(aside)
      const chrome =
        parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth) + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
      const gaps = 6 * Math.max(0, aside.children.length - 1) // .sns-side-block 的 gap
      const cap = Math.max(160, Math.floor(rowH - used - chrome - gaps))
      const wanted = Math.ceil(visibleAuthors.length * SNS_AUTHOR_ROW_STRIDE) + 4
      setAuthorListHeight(Math.min(wanted, cap))
    }
    measure()
    const ro = new ResizeObserver(measure)
    if (aside.parentElement) ro.observe(aside.parentElement)
    window.addEventListener('resize', measure)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [authorsLoading, visibleAuthors.length])

  const selectAllAuthors = () => {
    setSelected(new Set(authors.map((a) => a.username)))
  }
  // Virtuoso 头尾部件
  const snsVirtuosoComponents = useMemo(
    () => ({
      Header: () => (
        <>
          {hasNewer && (
            <button type="button" className="sns-newer-pill" onClick={() => void loadNewer()}>
              <RefreshCw size={13} />
              有新动态，点击刷新
            </button>
          )}
        </>
      ),
      Footer: () => (
        <div className="sns-feed-sentinel">
          {feedLoading && (
            <div className="wp-loading">
              <Loader2 className="spin" size={16} />
              加载中…
            </div>
          )}
          {!feedLoading && !hasMore && posts.length > 0 && <div className="sns-feed-end">已加载全部 {posts.length} 条动态</div>}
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
        onPreview={(src, isVideo, live, mediaIndex) => handlePreviewPost(post, src, isVideo, live, mediaIndex)}
        onDecrypt={(mediaIndex, src, isVideo) => previewSrcsRef.current.set(`${post.id}:${mediaIndex}`, { src, isVideo })}
        onPoster={onPoster}
        onDebug={setDebugPost}
        onDelete={handlePostDelete}
        onOpenAuthorPosts={handleOpenAuthor}
      />
    ),
    [handlePreviewPost, handlePostDelete, handleOpenAuthor, onPoster],
  )

  return (
    <div className="v09-page sns-page">
      {/* 缓存迁移提示 */}
      {migration?.needed && !migration.inProgress && (
        <div className="sns-migration-banner">
          <RefreshCw size={14} />
          <span>
            检测到旧版朋友圈缓存（{migration.totalFiles} 个文件），迁移后可加速媒体加载。
          </span>
          <button className="ghost-btn" disabled={migrationBusy} onClick={() => void startMigration()}>
            {migrationBusy ? '迁移中…' : '开始迁移'}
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

      {(selected.size > 0 || keyword || searchComments || dateJump) && (
        <div className="sns-filter-summary">
          <span className="sns-filter-summary-label">当前筛选</span>
          {selected.size > 0 && (
            <button className="chip chip-active" onClick={() => setSelected(new Set())} title="清除发布者筛选">
              <Users2 size={12} />
              {selected.size} 位发布者
              <X size={11} />
            </button>
          )}
          {keyword && (
            <button className="chip chip-active" onClick={() => { setKeyword(''); setKeywordDraft('') }} title="清除关键词">
              <Search size={12} />
              “{keyword}”{searchComments ? '（含评论）' : ''}
              <X size={11} />
            </button>
          )}
          {dateJump && (
            <button className="chip chip-active" onClick={() => { setDateJump(null); setShowJumpPopover(false) }} title="清除日期筛选">
              <CalendarDays size={12} />
              {new Date(dateJump.start * 1000).toLocaleDateString('zh-CN')}
              <X size={11} />
            </button>
          )}
        </div>
      )}

      {/* 页面级信息与动作放在页面级：统计是「整个归档」的数字，导出/刷新也是整页
          的动作，原来它们挤在筛选侧栏顶部，占了侧栏近三分之一高度，而侧栏真正
          的职责只有一个 —— 筛选。标题也不在这里重复（页面头已经写着「朋友圈」）。 */}
      <div className="sns-topbar">
        <div className="sns-topbar-stats">
          <div className="v09-stat">
            <b>
              <CountUp value={overview?.totalPosts ?? 0} />
            </b>
            <span>总动态</span>
          </div>
          <div className="v09-stat">
            <b>
              <CountUp value={overview?.totalFriends ?? 0} />
            </b>
            <span>好友</span>
          </div>
          {overview?.myPosts != null && (
            <div className="v09-stat">
              <b>
                <CountUp value={overview?.myPosts ?? 0} />
              </b>
              <span>我的动态</span>
            </div>
          )}
        </div>
        <div className="sns-topbar-actions">
          <div className="sns-protection-control">
          <button
            type="button"
            className={`chip ${antiDelete === 'installed' ? 'chip-active' : ''}`}
            disabled={antiDeleteBusy}
            aria-pressed={antiDelete === 'unknown' ? undefined : antiDelete === 'installed'}
            aria-busy={antiDeleteBusy}
            data-sns-anti-delete
            onClick={() => void toggleAntiDelete()}
            title={antiDelete === 'unknown' ? '重新检查朋友圈防删除状态' : antiDelete === 'installed' ? '点击关闭朋友圈防删除' : '点击开启朋友圈防删除'}
          >
            {antiDeleteBusy ? <Loader2 size={13} className="spin" /> : antiDelete === 'installed' ? <ShieldCheck size={13} /> : <ShieldOff size={13} />}
            {antiDeleteBusy ? '处理中…' : protection?.pending ? `待退出微信后${protection.desired ? '开启' : '关闭'}` : antiDelete === 'installed' ? '防删除已开启' : antiDelete === 'uninstalled' ? '防删除已关闭' : '防删除状态未知 · 重试'}
          </button>
          </div>
          {lastRead > 0 && <span className="v09-sub">上次读取 {new Date(lastRead).toLocaleTimeString()}</span>}
          <div className="sns-feed-actions" role="group" aria-label="动态操作">
          <button type="button" className="chip" aria-haspopup="dialog" onClick={() => setExportOpen(true)}>
            <Download size={13} />
            导出
          </button>
          <button type="button" className="chip" onClick={() => void handleRefresh()} title="刷新动态流与统计">
            <RefreshCw size={13} className={refreshSpin ? 'spin' : ''} />
            刷新
          </button>
          </div>
        </div>
      </div>

      <div className="sns-main">
        {/* 筛选侧栏：搜索 / 日期 / 发布者 三段，每段一条小标题。之前三段连着排，
            看起来像一坨输入框，用户分不清哪个框管什么。 */}
        <aside className="sns-sidebar" ref={sidebarRef}>
          <div className="sns-side-block">
            <div className="sns-side-label">
              <Search size={12} />
              搜索
            </div>
            <div className="sns-sidebar-search">
              <Search size={14} />
              <input
                value={keywordDraft}
                placeholder="搜索动态内容…"
                onChange={(e) => setKeywordDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') applyKeyword()
                }}
              />
              {keyword && (
                <button className="sns-sidebar-clear" title="清除关键词" onClick={() => { setKeyword(''); setKeywordDraft('') }}>
                  <X size={13} />
                </button>
              )}
            </div>
            <label className="sns-search-comments" title="开启后同时搜索正文与评论（数据量大时稍慢）">
              <input
                type="checkbox"
                checked={searchComments}
                onChange={(e) => {
                  setSearchComments(e.target.checked)
                  if (keyword) setKeyword(keyword.trim() || '')
                }}
              />
              <span>同时搜索评论</span>
            </label>
          </div>

          <div className="sns-side-block">
            <div className="sns-side-label">
              <CalendarDays size={12} />
              日期
            </div>
            <div className="sns-sidebar-date" ref={dateAnchorRef}>
              <button
                type="button"
                className={`sns-date-jump-btn ${dateJump ? 'active' : ''}`}
                onClick={openJumpPopover}
                title={dateJump ? new Date(dateJump.start * 1000).toLocaleDateString('zh-CN') : '按日期跳转'}
              >
                {dateJump ? new Date(dateJump.start * 1000).toLocaleDateString('zh-CN') : '按日期跳转'}
              </button>
              {dateJump && (
                <button className="sns-sidebar-clear" title="清除日期筛选" onClick={() => { setDateJump(null); setShowJumpPopover(false) }}>
                  <X size={13} />
                </button>
              )}
              {/* 日历浮层渲染到 body 下：侧栏本身是 `overflow: hidden` 的卡片，
                  挂在文档流里的弹层会被它整块裁掉，而且盖不过列表。 */}
              <FloatingLayer
                anchor={dateAnchorRef}
                open={showJumpPopover}
                placement="bottom-start"
                gap={6}
                width={244}
                minHeight={220}
                className="sns-calendar-layer"
              >
                <div className="sns-calendar-popover" ref={jumpPopoverRef}>
                  <div className="sns-calendar-head">
                    <button type="button" className="sns-calendar-nav" onClick={() => shiftJumpMonth(-1)} title="上个月">
                      <ChevronLeft size={14} />
                    </button>
                    <span className="sns-calendar-title">
                      {jumpPopoverDate.getFullYear()}年{jumpPopoverDate.getMonth() + 1}月
                    </span>
                    <button type="button" className="sns-calendar-nav" onClick={() => shiftJumpMonth(1)} title="下个月">
                      <ChevronRight size={14} />
                    </button>
                  </div>
                  <div className="sns-calendar-grid">
                    {['日', '一', '二', '三', '四', '五', '六'].map((w) => (
                      <span key={w} className="sns-calendar-weekday">
                        {w}
                      </span>
                    ))}
                    {jumpCalendarDays.map((day, idx) =>
                      day ? (
                        <button
                          key={idx}
                          type="button"
                          className={`sns-calendar-day ${dateJump && toDayKey(dateJump.start) === toDayKey(day.getTime() / 1000) ? 'selected' : ''}`}
                          onClick={() => jumpToDate(day)}
                        >
                          {day.getDate()}
                          {(jumpDateCounts[toDayKey(day.getTime() / 1000)] || 0) > 0 && <i className="sns-calendar-dot" />}
                        </button>
                      ) : (
                        <span key={idx} className="sns-calendar-empty" />
                      ),
                    )}
                  </div>
                  <div className="sns-calendar-foot">
                    {calendarFailed ? <button className="chip" onClick={() => void loadJumpDateCounts(jumpPopoverDate)}>日期统计失败 · 重试</button> : jumpDateCountsLoading ? (
                      <Loader2 size={12} className="spin" />
                    ) : (
                      <span>点击日期跳转到当天动态</span>
                    )}
                  </div>
                </div>
              </FloatingLayer>
            </div>
          </div>

          <div className="sns-side-block sns-side-block-grow">
            <div className="sns-side-label">
              <Users2 size={12} />
              发布者
              <div className="sns-side-label-actions">
                <button
                  className="sns-sidebar-reset"
                  title="刷新发布者列表与统计"
                  onClick={() => {
                    void loadOverview()
                    void loadAuthors()
                  }}
                >
                  <RefreshCw size={12} />
                  刷新
                </button>
                <button className="sns-sidebar-reset" onClick={selectAllAuthors}>
                  <CheckSquare size={12} />
                  全选
                </button>
                {(selected.size > 0 || keyword || searchComments || dateJump) && (
                  <button className="sns-sidebar-reset" onClick={clearFilters}>
                    <X size={12} />
                    重置
                  </button>
                )}
              </div>
            </div>

            <div className="sns-author-search">
              <Search size={13} />
              <input
                value={authorSearch}
                placeholder="搜索发布者"
                spellCheck={false}
                onChange={(e) => setAuthorSearch(e.target.value)}
              />
              {authorSearch && (
                <button
                  className="sns-author-search-clear"
                  title="清除发布者搜索"
                  onClick={() => setAuthorSearch('')}
                >
                  <X size={12} />
                </button>
              )}
            </div>

            {authorsLoading || visibleAuthors.length === 0 ? (
              <div className="sns-author-list sns-author-list-state">
                {authorsLoading && <div className="wp-loading">加载发布者…</div>}
                {!authorsLoading && authors.length === 0 && <div className="wp-empty">没有找到朋友圈数据。请确认当前账号的朋友圈可用，或点击刷新重试。</div>}
                {!authorsLoading && authors.length > 0 && visibleAuthors.length === 0 && (
                  <div className="wp-empty">无匹配发布者</div>
                )}
              </div>
            ) : (
              /**
               * 发布者列表必须虚拟滚动：实测这个侧栏是「朋友圈」切页最大的一笔开销
               * （229 行 + 164 张头像一次性挂上去，单帧 212.7ms、3 个 long task 共 413ms）。
               * 动态流早在用 Virtuoso，侧栏却一直全量渲染 —— 行数完全由朋友圈历史决定，
               * 越用越卡。虚拟滚动不改变交互（搜索、全选、单选、滚动位置都照旧），
               * 只是不再把 200+ 行同时留在 DOM 里。
               */
              <Virtuoso
                className="sns-author-list"
                style={authorListHeight ? { height: `${authorListHeight}px` } : undefined}
                data={visibleAuthors}
                computeItemKey={(_, a) => a.username}
                defaultItemHeight={38}
                increaseViewportBy={{ top: 200, bottom: 400 }}
                itemContent={(_, a) => (
                  <div className="sns-author-row">
                    <button
                      type="button"
                      className={`sns-author ${selected.has(a.username) ? 'sns-author-active' : ''}`}
                      onClick={() => toggleAuthor(a.username)}
                    >
                      <Avatar username={a.username} src={a.avatarUrl} name={a.displayName} size={26} shape="circle" />
                      <span className="sns-author-name" translate="no">{a.displayName}</span>
                      <span className="sns-author-count">{a.postCount ?? ''}</span>
                    </button>
                  </div>
                )}
              />
            )}
          </div>
        </aside>

        {/* 动态流（虚拟滚动：长列表仅渲染可视区域，显著降低 DOM 与内存占用） */}
        <div className="sns-feed">
          {feedError && <div className="wp-error" role="alert">
            {posts.length ? '已保留上次读取的动态。' : '读取朋友圈失败。'}{feedError}{' '}
            <button className="chip" type="button" onClick={() => void (retryRef.current === 'newer' ? loadNewer() : loadTimeline(retryRef.current === 'refresh'))}>重试</button>
          </div>}
          {posts.length === 0 && !feedLoading && !feedError && (
            <EmptyState
              icon={Images}
              title={selected.size > 0 || keyword || searchComments || dateJump ? '没有匹配的动态' : '暂无朋友圈数据'}
              hint={selected.size > 0 || keyword || searchComments || dateJump ? '试试调整筛选条件' : '请先在「连接微信」完成配置，或清除筛选条件后重试。'}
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
              <ChevronDown size={16} style={{ transform: 'rotate(180deg)' }} />
            </button>
          )}
        </div>
      </div>

      {/* 弹层 */}
      <SnsExportDialog
        open={exportOpen}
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
          onClose={() => setPreviewIndex(-1)}
          onNavigate={setPreviewIndex}
        />
      )}
    </div>
  )
}
