import { pushToast } from '../components/ui/ToastStack'
import { sessionKindOf } from '../utils/sessionKind'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
    ArrowLeft,
    Camera,
    ClipboardCopy,
    Download,
    Images,
    FileInput,
    Loader2,
    Palette,
    QrCode,
    Save,
    ShieldCheck,
    Trash2,
} from 'lucide-react'
import '../components/poster/poster.css'
import type { PosterItem, PosterOptions, PosterSession, PosterSourceKind } from '../components/poster/posterTypes.ts'
import { DEFAULT_POSTER_OPTIONS } from '../components/poster/posterTypes.ts'
import type { SavedPosterTemplate } from '../components/poster/posterTemplates.ts'
import {
    applyTemplate,
    contrastTextOn,
    getTemplate,
    parseSavedPosterTemplates,
    serializeSavedPosterTemplates,
    templateSupportsCrop,
    templateSupportsReorder,
} from '../components/poster/posterTemplates.ts'
import {
    applyCrop,
    applyMaskBox,
    applyReorder,
    applyVisibility,
    applyVisibilityAll,
    buildPosterPages,
    collectRedactionDictionary,
    estimateCaptureCost,
    isolateKeys,
} from '../components/poster/posterLayout.ts'
import { effectiveRedactionOptions, findRedactions, type RedactionMatch } from '../components/poster/posterRedaction.ts'
import type { PosterRenderContext } from '../components/poster/posterDom.ts'
import { PosterPreview, PREVIEW_PAGE_GAP, type PosterPreviewHandle } from '../components/poster/PosterPreview.tsx'
import { PosterItemEditor } from '../components/poster/PosterItemEditor.tsx'
import { PosterRedactionPanel, PosterStylePanel, PosterTemplatePicker } from '../components/poster/PosterControls.tsx'
import { PosterSourcePanel, type PosterSessionFilters } from '../components/poster/PosterSourcePanel.tsx'
import {
    capturePoster,
    copyImageToClipboard,
    detectQrBoxes,
    formatBytes,
    hasNativeSave,
    inlineItemImages,
    saveImage,
} from '../components/poster/posterCapture.ts'
import {
    loadSessionItems,
    loadSessions,
    itemFromMoment,
    loadSnsItems,
    loadItemImage,
    manualQuoteItem,
    posterChannelStatus,
    posterItemsFromReaderMessages,
    type PosterChannelStatus,
} from '../components/poster/posterSource.ts'
import type { ReaderPosterRequest } from './ReaderPage'

const SAVED_TEMPLATE_KEY = 'weport.poster.savedTemplates.v1'

const POSTER_STEPS = [
    { id: 'content', label: '内容', icon: FileInput },
    { id: 'style', label: '样式', icon: Palette },
    { id: 'privacy', label: '打码', icon: ShieldCheck },
] as const

const PAGE_SIZES = [[12000, '长图'], [1080, '1:1'], [1440, '3:4'], [1920, '9:16']] as const
const MESSAGE_LIMITS = [10, 30, 60, 100, 300]

const noop = () => undefined

const folderOf = (path: string) => path.replace(/[\\/][^\\/]*$/, '')

type PosterWorkflowStep = (typeof POSTER_STEPS)[number]['id']

function readSavedPosterTemplates(): SavedPosterTemplate[] {
    try {
        if (typeof window === 'undefined') return []
        const raw = window.localStorage.getItem(SAVED_TEMPLATE_KEY)
        return raw ? parseSavedPosterTemplates(JSON.parse(raw)) : []
    } catch {
        return []
    }
}

/**
 * 分享海报工作室（v1.2 §4）。
 *
 * ## 页面纪律
 *
 * 1. **打码是渲染期的事，不是导出期的事**：预览与导出共用 `posterDom` 的同一份
 *    DOM（`PosterPreview` 里用 `useLayoutEffect` 把 `renderPosterPages` 画进去），
 *    所以"预览里看得见马赛克"就等于"导出的图里有马赛克"。页面上还有一条说明条
 *    列出**实际命中**的种类与条数。
 * 2. **预览重绘要防抖**：改页脚文本、拖字号滑块时不能每个按键都重排 1080px 的
 *    整页（那是 `longTasks` 的来源）。所有输入先进 state，`useDebounced` 之后才
 *    参与 `buildPosterPages`。
 * 3. **拖动中不抓图**：`PosterItemEditor` 会把"正在拖"报上来，导出按钮此时禁用。
 * 4. **抓取库懒加载**：`html2canvas` 只在 `capturePoster` 里动态 import —— 打开
 *    这一页不该为它付解析成本（`App.tsx` 顶部注释点名过这件事）。
 * 5. **长任务的进度不放在页面 state 里**（铁律 3 的适用边界）：这里的"任务"是
 *    **渲染进程内的 DOM 抓取**，切页会连同 canvas 一起消失，主进程没有任何状态
 *    可恢复，所以它不该冒充主进程任务（`liveTask` + `BackgroundTasks` 是给
 *    主进程任务用的）。代价说清楚：抓取过程中切页 = 这次导出没了，界面上会提示
 *    "导出中请勿切页"。真正长的那部分（写盘）在主进程里，由 `poster:saveImage`
 *    的 Promise 负责。
 */
type PosterRequest = ReaderPosterRequest | { moment: import('../types/sns').SnsPost }
export default function PosterPage({ sourceRequest }: { sourceRequest?: PosterRequest }) {
    const [workflowStep, setWorkflowStep] = useState<PosterWorkflowStep>('content')
    const [options, setOptions] = useState<PosterOptions>(DEFAULT_POSTER_OPTIONS)
    const [items, setItems] = useState<PosterItem[]>([])
    const [source, setSource] = useState<PosterSourceKind>('session')
    const [channel, setChannel] = useState<PosterChannelStatus>(() => ({ sessions: false, messages: false, images: false, sns: false, missing: [] }))
    const [sessions, setSessions] = useState<PosterSession[]>([])
    const [sessionSearch, setSessionSearch] = useState('')
    const [sessionsLoading, setSessionsLoading] = useState(false)
    const [sessionsError, setSessionsError] = useState<string | null>(null)
    const [activeSession, setActiveSession] = useState<PosterSession | null>(null)
    const [filters, setFilters] = useState<PosterSessionFilters>({ startDate: '', endDate: '', limit: 30, onlyMine: false, onlyText: false })
    const [loadingItems, setLoadingItems] = useState(false)
    /** 正在挑来源（true）还是在整理已经载入的条目（false）。 */
    const [picking, setPicking] = useState(true)
    /** 条目来自本页读取的会话时，改读取条件会重新读取；从阅读器带进来的选中消息不会被覆盖。 */
    const [reloadable, setReloadable] = useState(false)
    const loadSeq = useRef(0)
    const [manualText, setManualText] = useState('')
    const [manualSender, setManualSender] = useState('')
    const [snsUsername, setSnsUsername] = useState('')
    const [snsKeyword, setSnsKeyword] = useState('')
    const setStatus = useCallback((status: { kind: 'ok' | 'error' | 'warn'; text: string; body?: string; folder?: string } | null) => {
        if (status) pushToast(status.kind === 'error' ? 'err' : status.kind === 'warn' ? 'info' : 'ok', status.text, status.body, status.folder ? 8000 : undefined, {
            key: 'poster',
            action: status.folder ? { label: '打开文件夹', run: () => void window.electronAPI.shell.openPath(status.folder!) } : undefined,
        })
    }, [])
    const [redactionConfirmSeen, setRedactionConfirmSeen] = useState(false)
    const [imageBusyKey, setImageBusyKey] = useState<string | null>(null)
    const [dragging, setDragging] = useState(false)
    const [exporting, setExporting] = useState(false)
    const [exportStage, setExportStage] = useState('')
    const [exportScale, setExportScale] = useState<1 | 2 | 3>(2)
    const [savedTemplates, setSavedTemplates] = useState<SavedPosterTemplate[]>(readSavedPosterTemplates)
    const [templateName, setTemplateName] = useState('')
    const importTemplateRef = useRef<HTMLInputElement | null>(null)
    const consumedSourceRef = useRef<PosterRequest | null>(null)
    const [qrNote, setQrNote] = useState<string | null>(null)
    const previewRef = useRef<PosterPreviewHandle | null>(null)

    // ---- 通道探测（挂载时一次）---------------------------------------------
    useEffect(() => {
        setChannel(posterChannelStatus())
    }, [])

    useEffect(() => {
        if (!sourceRequest || consumedSourceRef.current === sourceRequest) return
        if ('moment' in sourceRequest) {
            let current = true
            setSource('sns')
            setLoadingItems(true)
            void itemFromMoment(sourceRequest.moment).then(item => {
                if (!current) return
                setItems([item])
                setReloadable(false)
                setPicking(false)
                if (item.imageUnavailable) setStatus({ kind: 'warn', text: '首张图片不可用，请核对海报内容' })
            }).catch(e => { if (current) setStatus({ kind: 'error', text: String(e) }) })
              .finally(() => { if (current) setLoadingItems(false) })
            return () => { current = false }
        }
        consumedSourceRef.current = sourceRequest
        const sourceItems = posterItemsFromReaderMessages(sourceRequest.messages)
        setSource('session')
        setActiveSession({
            id: sourceRequest.sessionId,
            name: sourceRequest.sessionName,
            kind: sessionKindOf(sourceRequest.sessionId),
            lastAt: sourceItems[sourceItems.length - 1]?.ts ?? 0,
            summary: sourceItems[sourceItems.length - 1]?.text ?? '',
            messageCount: sourceItems.length,
        })
        setItems(sourceItems)
        setReloadable(false)
        setPicking(!sourceItems.length)
        if (!sourceItems.length) setStatus({ kind: 'warn', text: '所选消息无法用于制作海报' })
    }, [sourceRequest])

    useEffect(() => {
        try {
            window.localStorage.setItem(SAVED_TEMPLATE_KEY, serializeSavedPosterTemplates(savedTemplates))
        } catch {
            if (savedTemplates.length) setStatus({ kind: 'error', text: '保存样式失败，本机存储空间不足' })
        }
    }, [savedTemplates])

    const reloadSessions = useCallback(async () => {
        setSessionsLoading(true)
        setSessionsError(null)
        const result = await loadSessions()
        setSessions(result.sessions)
        setSessionsError(result.error ?? null)
        setSessionsLoading(false)
    }, [])

    useEffect(() => {
        void reloadSessions()
    }, [reloadSessions])

    // ---- 防抖：输入 → 预览 ------------------------------------------------
    /**
     * 只对**逐字符/逐像素变化**的字段做防抖（页脚文本、标题、字号、强调色）。
     * 条目级的改动（显隐 / 排序 / 裁剪 / 载入）是离散动作，立刻生效才有反馈。
     */
    const debouncedOptions = useDebounced(options, 160, ['footer', 'title', 'fontScale', 'accent'])
    const debouncedItems = items

    const dictionary = useMemo(
        () => collectRedactionDictionary(debouncedItems, [activeSession?.name ?? '', options.title]),
        [debouncedItems, activeSession?.name, options.title]
    )
    const redaction = useMemo(() => effectiveRedactionOptions(debouncedOptions.redaction, dictionary), [debouncedOptions.redaction, dictionary])

    const extras = useMemo(() => ({ sessionName: activeSession?.name ?? '' }), [activeSession?.name])

    /**
     * 渲染签名：**只包含真正影响画面的字段**（zoom 不在其中）。
     *
     * 预览与导出的模型都按它记忆。为什么不用 `options` 对象本身当依赖：预览缩放
     * （`options.zoom`）会换掉对象引用，于是每点一次缩放按钮就要把 1080px 的整页
     * 重排一遍 —— 那正是页面切换/交互预算里的长任务。签名字符串不变就一定不重排。
     */
    const renderSignature = useMemo(
        () =>
            JSON.stringify([
                debouncedOptions.template,
                debouncedOptions.theme,
                debouncedOptions.accent,
                debouncedOptions.fontScale,
                debouncedOptions.showAvatar,
                debouncedOptions.showBubble,
                debouncedOptions.showWatermark,
                debouncedOptions.showTimestamp,
                debouncedOptions.footer,
                debouncedOptions.title,
                debouncedOptions.pageMaxHeight,
                debouncedOptions.redaction.enabled,
                debouncedOptions.redaction.strength,
                debouncedOptions.redaction.kinds,
                dictionary,
            ]),
        [debouncedOptions, dictionary]
    )

    const model = useMemo(() => {
        const nextPages = debouncedItems.some(item => item.visible)
            ? buildPosterPages(debouncedItems, debouncedOptions, extras) : []
        const ctx: PosterRenderContext = { options: debouncedOptions, redaction, dictionary }
        const nextMatches: RedactionMatch[] = []
        if (redaction.kinds && redaction.kinds.length > 0) {
            for (const item of debouncedItems) {
                if (!item.visible) continue
                nextMatches.push(...findRedactions(item.text, redaction), ...findRedactions(item.senderName, redaction))
                if (item.quote) nextMatches.push(...findRedactions(item.quote.text, redaction))
            }
        }
        return { pages: nextPages, ctx, matches: nextMatches }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [debouncedItems, renderSignature, extras])

    const pages = model.pages
    const renderCtx = model.ctx
    const matches = model.matches
    const previewHeight = useMemo(
        () => pages.reduce((sum, page) => sum + page.height, 0) + Math.max(0, pages.length - 1) * PREVIEW_PAGE_GAP,
        [pages]
    )

    const cost = useMemo(() => estimateCaptureCost(debouncedItems, debouncedOptions, extras), [debouncedItems, renderSignature, extras])

    const patchOptions = useCallback((patch: Partial<PosterOptions>) => {
        setOptions((prev) => ({ ...prev, ...patch }))
    }, [])

    // ---- 内容装载 ----------------------------------------------------------
    const loadSession = useCallback(async (session: PosterSession, next: PosterSessionFilters, keepItems: boolean) => {
        const seq = ++loadSeq.current
        setActiveSession(session)
        setLoadingItems(true)
        const result = await loadSessionItems({
            sessionId: session.id,
            sessionName: session.name,
            startTs: next.startDate ? new Date(`${next.startDate}T00:00:00`).getTime() : 0,
            endTs: next.endDate ? new Date(`${next.endDate}T23:59:59`).getTime() : 0,
            onlyMine: next.onlyMine,
            onlyText: next.onlyText,
            max: next.limit,
        })
        if (seq !== loadSeq.current) return
        setLoadingItems(false)
        if (result.channelMissing || result.error) {
            setStatus({ kind: 'error', text: result.error || '读取消息失败' })
            return
        }
        if (!result.items.length) {
            setStatus({ kind: 'warn', text: keepItems ? '没有符合条件的消息' : '这个聊天没有可用于海报的消息' })
            if (!keepItems) return
        }
        setItems(result.items)
        setReloadable(true)
        setPicking(false)
    }, [])

    const changeFilters = useCallback((patch: Partial<PosterSessionFilters>) => {
        const next = { ...filters, ...patch }
        setFilters(next)
        if (activeSession) void loadSession(activeSession, next, true)
    }, [filters, activeSession, loadSession])

    const onLoadSns = useCallback(async () => {
        const seq = ++loadSeq.current
        setLoadingItems(true)
        const result = await loadSnsItems({
            usernames: snsUsername.trim() ? [snsUsername.trim()] : undefined,
            keyword: snsKeyword.trim() || undefined,
            limit: 30,
            inlineImages: true,
        })
        if (seq !== loadSeq.current) return
        setLoadingItems(false)
        if (result.channelMissing || result.error) setStatus({ kind: 'error', text: result.error || '读取朋友圈失败' })
        else if (!result.items.length) setStatus({ kind: 'warn', text: '没有符合条件的动态' })
        else {
            setActiveSession(null)
            setItems(result.items)
            setReloadable(false)
            setPicking(false)
        }
    }, [snsUsername, snsKeyword])

    const onAddManualQuote = useCallback(() => {
        const text = manualText.trim()
        if (!text) return
        setItems((prev) => [...prev, manualQuoteItem({ text, senderName: manualSender.trim() || '我' })])
        setManualText('')
        setReloadable(false)
        setPicking(false)
    }, [manualText, manualSender])

    const onLoadImage = useCallback(async (key: string) => {
        const item = items.find((entry) => entry.key === key)
        if (!item) return
        setImageBusyKey(key)
        const result = await loadItemImage(item)
        setImageBusyKey(null)
        if (!result.success || !result.src) {
            setStatus({ kind: 'error', text: `图片载入失败：${result.error ?? '未知原因'}` })
            return
        }
        setItems((prev) => prev.map((entry) => (entry.key === key ? { ...entry, imageSrc: result.src, imageUnavailable: false } : entry)))
    }, [items])

    const onLoadVisibleImages = useCallback(async () => {
        const targets = items.filter((item) => item.visible && item.kind === 'image' && item.imageUnavailable).slice(0, 9)
        if (targets.length === 0) {
            setStatus({ kind: 'warn', text: '图片都已载入' })
            return
        }
        setLoadingItems(true)
        let ok = 0
        // 一批解密完再提交一次 state。
        // 以前每张图都 setItems 一次，而 `model` / `cost` 都依赖 items —— 也就是每张图都会重跑
        // 一遍 `buildPosterPages` + 整张 1080px 的 `renderPosterPages`：点一次"载入可见图片"
        // 就是 9 轮渲染（bench 的 longTasks == 0 门限就是被这个打穿的）。
        const loaded = new Map<string, string>()
        for (const target of targets) {
            const result = await loadItemImage(target)
            if (result.success && result.src) {
                ok += 1
                loaded.set(target.key, result.src)
            }
        }
        if (loaded.size > 0) {
            setItems((prev) =>
                prev.map((entry) => {
                    const src = loaded.get(entry.key)
                    return src ? { ...entry, imageSrc: src, imageUnavailable: false } : entry
                })
            )
        }
        setLoadingItems(false)
        setStatus({ kind: ok > 0 ? 'ok' : 'error', text: ok > 0 ? `已载入 ${ok}/${targets.length} 张图片` : '图片载入失败，请先在微信中打开这些图片' })
    }, [items])

    const onDetectQr = useCallback(async () => {
        const images = items.filter((item) => item.visible && item.imageSrc)
        if (images.length === 0) {
            setQrNote('请先载入图片。')
            return
        }
        let supported = false
        let hits = 0
        for (const item of images) {
            const result = await detectQrBoxes(item.imageSrc as string)
            if (!result.supported) {
                setQrNote('本机无法识别二维码，请在“内容”中手动框选。')
                return
            }
            supported = true
            for (const box of result.boxes) {
                hits += 1
                setItems((prev) => prev.map((entry) => (entry.key === item.key ? { ...entry, maskBox: { x: box.x, y: box.y, w: box.w, h: box.h } } : entry)))
            }
        }
        if (!supported) setQrNote('本机无法识别二维码，请在“内容”中手动框选。')
        else setQrNote(hits > 0 ? `检测到 ${hits} 个二维码并已遮挡` : '没有检测到二维码')
    }, [items])

    // ---- 导出 --------------------------------------------------------------
    const runExport = useCallback(
        async (mode: 'save' | 'clipboard') => {
            if (dragging) {
                setStatus({ kind: 'warn', text: '请先完成排序再导出' })
                return
            }
            if (!debouncedItems.some((item) => item.visible)) {
                setStatus({ kind: 'warn', text: '请至少选择一条内容' })
                return
            }
            const host = previewRef.current?.exportHost()
            if (!host) {
                setStatus({ kind: 'error', text: '页面尚未就绪，请重试。' })
                return
            }
            setExporting(true)
            setStatus(null)
            setExportStage('准备图片…')
            try {
                // 跨源图片先 inline：weport-media:// 与 CDN 直接画进 canvas 会把它标脏，
                // toDataURL 抛 SecurityError（见 posterCapture 顶部注释）。
                const prepared = await inlineItemImages(debouncedItems)
                if (prepared.some((item) => item.imageUnavailable && item.kind === 'image')) {
                    setExportStage('部分图片无法读取，将显示为空白…')
                }
                const result = await capturePoster({
                    host,
                    items: prepared,
                    options: debouncedOptions,
                    extras,
                    ctx: renderCtx,
                    scale: exportScale,
                    onStage: (stage, done, total) => {
                        if (stage === 'capture') setExportStage(`抓取第 ${done}/${total} 页…`)
                        else if (stage === 'relayout') setExportStage('正在排版…')
                        else setExportStage('排版…')
                    },
                })
                if (result.pages.length === 0) {
                    setStatus({ kind: 'error', text: `导出失败：${result.failures[0]?.error ?? '没有可导出的内容'}` })
                    return
                }

                if (mode === 'clipboard') {
                    const copied = await copyImageToClipboard(result.pages[0].dataUrl)
                    setStatus(
                        copied.success
                            ? { kind: 'ok', text: `已复制第 1 页到剪贴板（${result.pages[0].width}×${result.pages[0].height}，${formatBytes(result.pages[0].bytes)}）` }
                            : { kind: 'error', text: `复制失败：${copied.error ?? '当前环境不支持'}。请改用“导出图片”` }
                    )
                    return
                }

                const fallback = !hasNativeSave()
                const saved: string[] = []
                const failures: string[] = []
                for (const page of result.pages) {
                    const outcome = await saveImage({ dataUrl: page.dataUrl, fileName: page.name })
                    if (outcome.success) saved.push(outcome.path ?? page.name)
                    else failures.push(`${page.name}：${outcome.error ?? '未知原因'}`)
                }
                // canvas 超限预警优先显示：它意味着"图可能被裁"，比一个漂亮的"已保存"重要
                const warningText = result.warnings.length > 0 ? `⚠ ${result.warnings.join(' ')} ` : ''
                if (failures.length > 0 && saved.length === 0) {
                    setStatus({ kind: 'error', text: `${warningText}保存失败：${failures.join('；')}` })
                } else if (fallback) {
                    setStatus({
                        kind: 'warn',
                        text: `已保存 ${saved.length} 张海报`,
                        body: `${warningText}文件在系统的下载目录中。`,
                    })
                } else {
                    setStatus({
                        kind: result.warnings.length > 0 ? 'warn' : 'ok',
                        text: failures.length > 0 ? `已保存 ${saved.length} 张海报，${failures.length} 张失败` : `已保存 ${saved.length} 张海报`,
                        body: `${warningText}${saved.length === 1 ? saved[0] : folderOf(saved[0])}`,
                        folder: folderOf(saved[0]),
                    })
                }
            } catch (e) {
                setStatus({ kind: 'error', text: `导出异常：${String(e)}` })
            } finally {
                setExporting(false)
                setExportStage('')
            }
        },
        [debouncedItems, debouncedOptions, dragging, exportScale, extras, renderCtx]
    )

    const saveTemplate = useCallback(() => {
        const name = templateName.trim()
        if (!name) return
        const template: SavedPosterTemplate = {
            id: `poster-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
            name: name.slice(0, 60),
            options: { ...options, redaction: { ...options.redaction, kinds: [...options.redaction.kinds] } },
            createdAt: Date.now(),
        }
        setSavedTemplates((current) => [template, ...current])
        setTemplateName('')
        setStatus({ kind: 'ok', text: `已保存样式“${template.name}”` })
    }, [options, templateName])

    const exportTemplates = useCallback(() => {
        if (savedTemplates.length === 0) {
            setStatus({ kind: 'warn', text: '还没有保存过样式' })
            return
        }
        const blob = new Blob([serializeSavedPosterTemplates(savedTemplates)], { type: 'application/json;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = `weport-poster-templates-${new Date().toISOString().slice(0, 10)}.json`
        anchor.click()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        setStatus({ kind: 'ok', text: `已导出 ${savedTemplates.length} 个样式` })
    }, [savedTemplates])

    const importTemplates = useCallback(async (file?: File) => {
        if (!file) return
        try {
            const imported = parseSavedPosterTemplates(JSON.parse(await file.text()))
            if (imported.length === 0) {
                setStatus({ kind: 'error', text: '文件中没有可用的海报样式' })
                return
            }
            setSavedTemplates((current) => {
                const byId = new Map(current.map((item) => [item.id, item]))
                for (const item of imported) {
                    const previous = byId.get(item.id)
                    if (previous && previous.name !== item.name) {
                        const id = `${item.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
                        byId.set(id, { ...item, id })
                    } else {
                        byId.set(item.id, item)
                    }
                }
                return [...byId.values()]
            })
            setStatus({ kind: 'ok', text: `已导入 ${imported.length} 个样式` })
        } catch (error) {
            setStatus({ kind: 'error', text: `无法读取样式文件：${String((error as Error)?.message || error)}` })
        } finally {
            if (importTemplateRef.current) importTemplateRef.current.value = ''
        }
    }, [])

    const visibleItems = items.filter((item) => item.visible)
    const visibleImages = visibleItems.filter((item) => item.kind === 'image')
    const maskedImages = visibleImages.filter((item) => Boolean(item.maskBox)).length
    const pendingImages = visibleImages.filter((item) => item.imageUnavailable).length
    const loadedImages = visibleImages.filter((item) => Boolean(item.imageSrc)).length
    const exportDisabled = visibleItems.length === 0 || exporting || dragging
    const showPicker = picking || (!items.length && !reloadable)
    const showSample = () => {
        loadSeq.current++
        setLoadingItems(false)
        setSource('manual')
        setActiveSession(null)
        setItems([manualQuoteItem({ text: '雨停了，桥下的水面映着整座城的灯。', senderName: '示例' })])
        setReloadable(false)
        setPicking(false)
        setWorkflowStep('style')
    }

    return (
        <div className="v09-page poster-root" style={{ '--pp-accent': options.accent, '--pp-accent-ink': contrastTextOn(options.accent) } as CSSProperties}>
            <div className="poster-grid">
                <section className="poster-side-panel" aria-label="海报设置">
                    <nav className="ui-segmented poster-steps" aria-label="海报设置">
                        {POSTER_STEPS.map((step) => (
                            <button key={step.id} type="button" className="poster-workflow-step" data-step={step.id} aria-pressed={workflowStep === step.id} onClick={() => setWorkflowStep(step.id)}>
                                <step.icon size={14} />{step.label}
                            </button>
                        ))}
                    </nav>

                    <div key={workflowStep} className="poster-step-scroll" data-step={workflowStep}>
                        {workflowStep === 'content' ? (showPicker ? (
                            <>
                                {items.length > 0 ? (
                                    <button type="button" className="ui-link poster-back" onClick={() => setPicking(false)}><ArrowLeft size={13} />返回已选内容</button>
                                ) : null}
                                <PosterSourcePanel
                                    source={source}
                                    onSourceChange={setSource}
                                    search={sessionSearch}
                                    onSearchChange={setSessionSearch}
                                    sessions={sessions}
                                    sessionsLoading={sessionsLoading}
                                    sessionsError={sessionsError}
                                    channel={channel}
                                    activeSessionId={activeSession?.id ?? null}
                                    onSelectSession={(session) => void loadSession(session, filters, false)}
                                    onReloadSessions={() => void reloadSessions()}
                                    loadingItems={loadingItems}
                                    snsUsername={snsUsername}
                                    onSnsUsernameChange={setSnsUsername}
                                    snsKeyword={snsKeyword}
                                    onSnsKeywordChange={setSnsKeyword}
                                    onLoadSns={() => void onLoadSns()}
                                    manualText={manualText}
                                    onManualTextChange={setManualText}
                                    manualSender={manualSender}
                                    onManualSenderChange={setManualSender}
                                    onAddManualQuote={onAddManualQuote}
                                />
                            </>
                        ) : (
                            <section className="poster-items-panel" id="poster-content-items" aria-label="海报内容">
                                <div className="poster-section-title">
                                    <h3 translate="no">{activeSession?.name ?? (source === 'sns' ? '朋友圈动态' : '手写文字')}</h3>
                                    <button type="button" className="ui-link" onClick={() => setPicking(true)}>{source === 'manual' ? '添加内容' : '更换内容'}</button>
                                </div>
                                {reloadable ? (
                                    <div className="poster-load-filters">
                                        <select className="ui-input" aria-label="消息数量" value={filters.limit} onChange={(event) => changeFilters({ limit: Number(event.target.value) })}>
                                            {MESSAGE_LIMITS.map((limit) => <option key={limit} value={limit}>{`最多 ${limit} 条`}</option>)}
                                        </select>
                                        <label className="check-row"><input type="checkbox" checked={filters.onlyMine} onChange={(event) => changeFilters({ onlyMine: event.target.checked })} />只看我发的</label>
                                        <label className="check-row"><input type="checkbox" checked={filters.onlyText} onChange={(event) => changeFilters({ onlyText: event.target.checked })} />只看文字</label>
                                        <details>
                                            <summary>{filters.startDate || filters.endDate ? '已限定日期' : '限定日期'}</summary>
                                            <div className="poster-dates">
                                                <input className="ui-input" type="date" value={filters.startDate} max={filters.endDate || undefined} aria-label="开始日期" onChange={(event) => changeFilters({ startDate: event.target.value })} />
                                                <span>至</span>
                                                <input className="ui-input" type="date" value={filters.endDate} min={filters.startDate || undefined} aria-label="结束日期" onChange={(event) => changeFilters({ endDate: event.target.value })} />
                                            </div>
                                        </details>
                                    </div>
                                ) : null}
                                {items.length > 0 ? (
                                    <PosterItemEditor
                                        items={items}
                                        onReorder={(from, to) => setItems((prev) => applyReorder(prev, from, to))}
                                        onToggleVisible={(key, visible) => setItems((prev) => applyVisibility(prev, key, visible))}
                                        onSetAllVisible={(visible) => setItems((prev) => applyVisibilityAll(prev, visible))}
                                        onIsolate={(keys) => setItems((prev) => isolateKeys(prev, keys))}
                                        onCrop={(key, crop) => setItems((prev) => applyCrop(prev, key, crop))}
                                        onMaskBox={(key, box) => setItems((prev) => applyMaskBox(prev, key, box))}
                                        onLoadImage={(key) => void onLoadImage(key)}
                                        reorderEnabled={templateSupportsReorder(options.template)}
                                        cropEnabled={templateSupportsCrop(options.template)}
                                        onDragStateChange={setDragging}
                                        busyKey={imageBusyKey}
                                    />
                                ) : <span className="poster-hint">{loadingItems ? '正在读取消息…' : '没有符合条件的消息'}</span>}
                            </section>
                        )) : null}

                        {workflowStep === 'style' ? (
                            <section className="poster-form" aria-label="样式">
                                <PosterTemplatePicker options={options} onApply={(id) => setOptions((prev) => applyTemplate(prev, id))} />
                                <div className="poster-line" role="group" aria-label="尺寸">
                                    <span>尺寸</span>
                                    <div className="ui-segmented">
                                        {PAGE_SIZES.map(([height, name]) => (
                                            <button key={height} type="button" aria-pressed={options.pageMaxHeight === height} onClick={() => patchOptions({ pageMaxHeight: height })}>{name}</button>
                                        ))}
                                    </div>
                                </div>
                                <PosterStylePanel options={options} onChange={patchOptions} />

                                <details className="poster-saved">
                                    <summary>{savedTemplates.length > 0 ? `我的样式（${savedTemplates.length}）` : '保存为我的样式'}</summary>
                                    <div className="poster-saved-template-add">
                                        <input
                                            className="ui-input"
                                            value={templateName}
                                            maxLength={60}
                                            placeholder="样式名称"
                                            aria-label="样式名称"
                                            onChange={(event) => setTemplateName(event.target.value)}
                                            onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) saveTemplate() }}
                                        />
                                        <button type="button" className="ghost-btn" disabled={!templateName.trim()} onClick={saveTemplate}><Save size={14} />保存</button>
                                    </div>
                                    {savedTemplates.length > 0 ? (
                                        <ul className="poster-saved-template-list">
                                            {savedTemplates.map((template) => (
                                                <li key={template.id}>
                                                    <button type="button" className="poster-saved-template-apply" onClick={() => setOptions((current) => ({ ...template.options, redaction: current.redaction }))}>
                                                        <span translate="no">{template.name}</span>
                                                        <small>{getTemplate(template.options.template).name}</small>
                                                    </button>
                                                    <button type="button" className="icon-btn" aria-label={`删除样式 ${template.name}`} title="删除" onClick={() => setSavedTemplates((current) => current.filter((item) => item.id !== template.id))}>
                                                        <Trash2 size={13} />
                                                    </button>
                                                </li>
                                            ))}
                                        </ul>
                                    ) : null}
                                    <div className="poster-items-bar">
                                        <button type="button" className="ui-link" onClick={() => importTemplateRef.current?.click()}>从文件导入</button>
                                        {savedTemplates.length > 0 ? <button type="button" className="ui-link" onClick={exportTemplates}>导出到文件</button> : null}
                                        <input ref={importTemplateRef} type="file" accept="application/json,.json" hidden onChange={(event) => void importTemplates(event.target.files?.[0])} />
                                    </div>
                                </details>
                            </section>
                        ) : null}

                        {workflowStep === 'privacy' ? (
                            <section className="poster-form" aria-label="打码">
                                <PosterRedactionPanel
                                    options={options}
                                    onChange={(patch) => setOptions((prev) => ({ ...prev, redaction: { ...prev.redaction, ...patch } }))}
                                    matches={matches}
                                    confirmRequired={!redactionConfirmSeen}
                                    onConfirmDisable={() => setRedactionConfirmSeen(true)}
                                />
                                {visibleImages.length > 0 ? (
                                    <div className="poster-image-privacy">
                                        <div className="poster-section-title">
                                            <h3>图片</h3>
                                            <span>{`${visibleImages.length} 张，已手动遮挡 ${maskedImages} 张`}</span>
                                        </div>
                                        <span className="poster-hint">自动打码只处理文字。图片中的姓名、号码和二维码需要手动框选遮挡。</span>
                                        <div className="poster-privacy-actions">
                                            <button type="button" className="ghost-btn" onClick={() => setWorkflowStep('content')}><Images size={14} />手动遮挡</button>
                                            {pendingImages > 0 ? (
                                                <button type="button" className="ghost-btn" onClick={() => void onLoadVisibleImages()} disabled={loadingItems}>
                                                    {loadingItems ? <Loader2 size={14} className="spin" /> : <Camera size={14} />}
                                                    {`载入图片（${Math.min(pendingImages, 9)}）`}
                                                </button>
                                            ) : null}
                                            <button type="button" className="ghost-btn" onClick={() => void onDetectQr()} disabled={loadedImages === 0}><QrCode size={14} />查找二维码</button>
                                        </div>
                                        {qrNote ? <span className="poster-hint" role="status">{qrNote}</span> : null}
                                    </div>
                                ) : null}
                            </section>
                        ) : null}
                    </div>

                    <div className="poster-step-footer">
                        {cost.over2s ? <span className="poster-hint">内容较多，导出可能需要几秒。</span> : null}
                        <select className="ui-input" value={exportScale} disabled={exporting} title="图片清晰度" aria-label="图片清晰度" onChange={(event) => setExportScale(Number(event.target.value) as 1 | 2 | 3)}>
                            <option value={1}>标准</option>
                            <option value={2}>高清</option>
                            <option value={3}>超清</option>
                        </select>
                        <button type="button" className="ghost-btn" disabled={exportDisabled} onClick={() => void runExport('clipboard')} title={pages.length > 1 ? '复制第 1 页' : '复制图片'}>
                            <ClipboardCopy size={14} />复制
                        </button>
                        <button type="button" className="primary-btn poster-step-export" disabled={exportDisabled} onClick={() => void runExport('save')}>
                            {exporting ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                            {exporting ? '正在导出…' : '导出图片'}
                        </button>
                    </div>
                </section>

                <div className="poster-preview-pane">
                    <PosterPreview
                        ref={previewRef}
                        pages={pages}
                        options={debouncedOptions}
                        ctx={renderCtx}
                        zoom={options.zoom}
                        onZoomChange={(zoom) => patchOptions({ zoom })}
                        onMasked={noop}
                        totalHeight={previewHeight}
                        busy={exporting}
                        busyText={exportStage || '正在导出，请勿离开此页面'}
                        onShowSample={showSample}
                    />
                </div>
            </div>
        </div>
    )
}

/**
 * 防抖：只有当**列出的字段**变化时才延迟生效，其它改动（换模板、切显隐）立刻生效。
 *
 * 这样"拖字号滑块 / 打字"不会每个输入事件都触发一次 1080px 整页重排，而"点一下变了
 * 什么"仍然即时可见。选择器只认这几个字段，是因为它们才是逐字符/逐像素变化的。
 */
function useDebounced<T extends object>(value: T, delay: number, keys: Array<keyof T>): T {
    const [debounced, setDebounced] = useState(value)
    const valueRef = useRef(value)
    valueRef.current = value
    const signature = keys.map((key) => JSON.stringify(value[key] ?? null)).join('|')
    const lastSignature = useRef(signature)
    /** 上一次**已经提交给预览**的值：用它判"这一轮到底有没有变化"。 */
    const flushed = useRef(value)

    useEffect(() => {
        // 没有真实变化就直接返回。少了这一步会成死循环：effect 里 setState →
        // 重渲染 → 新对象引用 → effect 再跑 → 再 setState……
        if (value === flushed.current) return
        if (lastSignature.current === signature) {
            // 非防抖字段：立刻同步（换模板、切显隐这类要即时反馈）
            flushed.current = value
            setDebounced(value)
            return
        }
        const timer = window.setTimeout(() => {
            lastSignature.current = signature
            flushed.current = valueRef.current
            setDebounced(valueRef.current)
        }, delay)
        return () => window.clearTimeout(timer)
    }, [signature, delay, value])

    return debounced
}
