/**
 * 朋友圈图片导出（v1.3.6 实验功能）。
 *
 * 只导出图片本身：原图优先，文件名带发布时间，可按发布者分文件夹，并附一份 CSV 清单。
 * 没有取到的图片逐张写进清单，不静默跳过；可选用决策模型按描述筛选，
 * 判断不出来的图片单独放进「未判定」文件夹，由用户自己看。
 */
import { createHash } from 'crypto'
import { existsSync, mkdirSync } from 'fs'
import { readFile, utimes, writeFile } from 'fs/promises'
import { join } from 'path'
import type { SnsMedia, SnsPost } from './snsService'
import { readTimelinePage, type TimelineCursor } from '../../src/utils/snsPagination'
import { DecisionInputError, type DecisionAnswer, type DecisionPart, type DecisionQuestion } from './decision/decisionClient'
import { toCsv } from './decision/decisionRunService'

const CONCURRENCY = 5

export interface SnsImageScope { usernames?: string[]; keyword?: string; startTime?: number; endTime?: number }
export interface SnsImageExportOptions extends SnsImageScope {
  outputDir: string
  groupByAuthor?: boolean
  decision?: { criterion: string; threshold: number }
}
export interface SnsImageExportResult {
  success: boolean
  stopped?: boolean
  filePath?: string
  error?: string
  postCount: number
  /** 时间范围内的图片总数。 */
  total: number
  saved: number
  rejected: number
  undecided: number
  failed: number
  thumbnails: number
  model?: string
  fallbackReason?: string
}
export interface SnsImageExportDeps {
  getTimeline(limit: number, offset: number, usernames?: string[], keyword?: string, startTime?: number, endTime?: number): Promise<{ success: boolean; timeline?: SnsPost[]; error?: string }>
  downloadImage(url: string, key?: string | number): Promise<{ success: boolean; data?: Buffer; contentType?: string; cachePath?: string; status?: number; error?: string; thumbnail?: boolean }>
  isVideoUrl(url: string): boolean
  /** 链接、音乐、视频号等分享卡片只有封面，不算发布者的图片。 */
  isShareCard?(post: SnsPost): boolean
  /** 账号已切换时抛出：一次导出只能包含开始时那个账号的图片。 */
  assertAccount?(): void
  /** 缩小并转成决策模型接受的 data URL；无法解码时返回 null。 */
  encodeForDecision(data: Buffer): string | null
  createClient(): { ask(state: DecisionPart[], questions: Record<string, DecisionQuestion>, signal?: AbortSignal): Promise<Record<string, DecisionAnswer>>; usedModels: string[]; fallbackReason: string }
}
export interface SnsImageExportControl {
  shouldStop?: () => boolean
  recordCreatedFile?: (path: string) => void
  recordCreatedDir?: (path: string) => void
}

interface ImageItem { post: SnsPost; media: SnsMedia; index: number }

const pad = (value: number) => String(value).padStart(2, '0')
function stamp(seconds: number, separator: string): string {
  const d = new Date(seconds * 1000)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}${separator}${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`
}

export function safeFolderName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = [...name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')].slice(0, 60).join('').replace(/[. ]+$/, '').trim()
  return !cleaned || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned) ? `_${cleaned}` : cleaned
}

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp', 'image/avif': 'avif', 'image/heic': 'heic', 'image/heif': 'heif',
}

export async function collectSnsImages(deps: Pick<SnsImageExportDeps, 'getTimeline' | 'isVideoUrl' | 'isShareCard' | 'assertAccount'>, scope: SnsImageScope, onPage?: (posts: number) => boolean): Promise<{ items: ImageItem[]; posts: number; people: number } | null> {
  const items: ImageItem[] = []
  const people = new Set<string>()
  const seen = new Set<string>()
  let cursor: TimelineCursor | null = { end: scope.endTime || 0, offset: 0 }
  while (cursor) {
    if (onPage && !onPage(seen.size)) return null
    const page: { rows: SnsPost[]; next: TimelineCursor | null } = await readTimelinePage<SnsPost>(
      (limit, at) => deps.getTimeline(limit, at.offset, scope.usernames?.length ? scope.usernames : undefined, scope.keyword, scope.startTime, at.end),
      cursor, 200,
    )
    deps.assertAccount?.()
    const before = seen.size
    for (const post of page.rows) {
      if (seen.has(post.id)) continue
      seen.add(post.id)
      if (deps.isShareCard?.(post)) continue
      ;(post.media || []).forEach((media, index) => {
        const source = media.url || media.thumb
        if (!source || deps.isVideoUrl(source)) return
        items.push({ post, media, index })
        people.add(post.username)
      })
    }
    if (page.next && seen.size === before) throw new Error('朋友圈分页未推进，请重试')
    cursor = page.next
  }
  return { items, posts: seen.size, people: people.size }
}

/** 面向用户的失败原因；技术细节只在无法归类时保留。 */
function describeFailure(status: number | undefined, error: string): string {
  if (status === 404 || status === 410) return '微信服务器已清理原图，本机微信也没有保存'
  if (status === 400 || status === 403) return '微信服务器拒绝访问，图片链接已失效'
  if (status && status >= 500) return '微信服务器暂时不可用，请稍后重试'
  if (/超时|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|socket/i.test(error)) return '网络连接失败，请检查网络后重试'
  return error || '下载失败'
}

async function fetchImage(deps: SnsImageExportDeps, { media }: ImageItem): Promise<{ data: Buffer; mime: string; thumbnail: boolean } | { error: string }> {
  let status: number | undefined
  let error = ''
  const sources = media.url ? [{ url: media.url, thumbnail: false }] : []
  if (media.thumb && media.thumb !== media.url && !deps.isVideoUrl(media.thumb)) sources.push({ url: media.thumb, thumbnail: true })
  for (const { url, thumbnail } of sources) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
      const result = await deps.downloadImage(url, media.key).catch((failure): Awaited<ReturnType<SnsImageExportDeps['downloadImage']>> => ({ success: false, error: String(failure) }))
      const data = result.success ? result.data || (result.cachePath ? await readFile(result.cachePath) : undefined) : undefined
      if (data?.length && (result.contentType || '').startsWith('image/')) return { data, mime: result.contentType!, thumbnail: thumbnail || result.thumbnail === true }
      status = result.status ?? status
      error = result.error || error
      // 明确的拒绝重试也不会变；超时与 5xx 才值得再试。
      if (result.status && result.status < 500) break
    }
  }
  return { error: describeFailure(status, error) }
}

export async function exportSnsImages(
  deps: SnsImageExportDeps, options: SnsImageExportOptions,
  onProgress: (progress: { current: number; total: number; status: string; saved: number }) => void,
  control: SnsImageExportControl = {},
): Promise<SnsImageExportResult> {
  const result: SnsImageExportResult = { success: true, postCount: 0, total: 0, saved: 0, rejected: 0, undecided: 0, failed: 0, thumbnails: 0 }
  const stopped = () => control.shouldStop?.() === true
  onProgress({ current: 0, total: 0, status: '正在读取朋友圈…', saved: 0 })
  const found = await collectSnsImages(deps, options, (posts) => {
    if (posts) onProgress({ current: 0, total: 0, status: `已读取 ${posts} 条动态…`, saved: 0 })
    return !stopped()
  })
  if (!found) return { ...result, stopped: true }
  result.postCount = found.posts
  result.total = found.items.length
  if (!found.items.length) return result

  const ensureDir = (dir: string) => {
    if (existsSync(dir)) return
    mkdirSync(dir, { recursive: true })
    control.recordCreatedDir?.(dir)
  }
  ensureDir(options.outputDir)
  // 每次导出单独一个文件夹：不会与上一次的结果混在一起，也不会覆盖用户已有的文件。
  const base = join(options.outputDir, `朋友圈图片 ${stamp(Date.now() / 1000, ' ')}`)
  let root = base
  for (let n = 2; existsSync(root); n += 1) root = `${base} (${n})`
  ensureDir(root)
  result.filePath = root

  const folders = new Map<string, string>()
  const usedFiles = new Set<string>()
  const folderOf = (post: SnsPost): string => {
    if (!options.groupByAuthor) return ''
    let folder = folders.get(post.username)
    if (!folder) {
      folder = safeFolderName(post.nickname || post.username)
      const taken = [...folders.values()].some((name) => name.toLowerCase() === folder!.toLowerCase())
      if (taken || folder === '未判定') folder += ` ${createHash('md5').update(post.username).digest('hex').slice(0, 6)}`
      folders.set(post.username, folder)
    }
    return folder
  }

  const client = options.decision ? deps.createClient() : null
  const abort = new AbortController()
  const rows: unknown[][] = new Array(found.items.length)
  let done = 0
  let next = 0

  const handle = async (item: ImageItem, position: number) => {
    const { post } = item
    const row = (file: string, status: string, score = '') => {
      rows[position] = [file, post.nickname || post.username, stamp(post.createTime, ' ').replace(/\.(\d\d)\.(\d\d)$/, ':$1:$2'), post.contentDesc || '', status, score]
    }
    const image = await fetchImage(deps, item)
    deps.assertAccount?.()
    if ('error' in image) {
      result.failed += 1
      row('', `未导出：${image.error}`)
      return
    }
    let folder = folderOf(post)
    let status = image.thumbnail ? '已导出（原图不可用，保存的是缩略图）' : '已导出'
    let scoreText = ''
    if (client && options.decision) {
      const url = deps.encodeForDecision(image.data)
      let score: number | undefined
      if (url) {
        try {
          const answers = await client.ask(
            [{ type: 'text', text: '请判断下面这张图片。' }, { type: 'image_url', image_url: { url } }],
            { match: { type: 'noul', instructions: `这张图片是否符合以下描述：${options.decision.criterion}\n只根据画面内容判断。` } }, abort.signal,
          )
          score = answers.match?.score
        } catch (error) {
          if (!(error instanceof DecisionInputError)) throw error
        }
      }
      if (score === undefined) {
        result.undecided += 1
        folder = join('未判定', folder)
        status = '未判定：图片无法由模型识别'
      } else {
        scoreText = score.toFixed(2)
        if (score < options.decision.threshold) {
          result.rejected += 1
          row('', '不符合描述，未导出', scoreText)
          return
        }
      }
    }
    if (stopped()) return
    const dir = join(root, folder)
    ensureDir(dir)
    const suffix = createHash('md5').update(post.id).digest('hex').slice(0, 6)
    const stem = `${stamp(post.createTime, '_')}_${suffix}_${item.index + 1}`
    const extension = EXTENSIONS[image.mime] || 'jpg'
    let name = `${stem}.${extension}`
    // 短摘要可能相同；重名会覆盖前一张图片。
    if (usedFiles.has(join(dir, name))) name = `${stem}_${position + 1}.${extension}`
    const file = join(dir, name)
    usedFiles.add(file)
    control.recordCreatedFile?.(file)
    await writeFile(file, image.data)
    await utimes(file, post.createTime, post.createTime).catch(() => undefined)
    if (image.thumbnail) result.thumbnails += 1
    if (!status.startsWith('未判定')) result.saved += 1
    row(join(folder, name), status, scoreText)
  }

  const worker = async () => {
    while (next < found.items.length && !stopped() && !abort.signal.aborted) {
      const position = next++
      try {
        deps.assertAccount?.()
        await handle(found.items[position], position)
      } catch (error) {
        abort.abort()
        throw error
      }
      done += 1
      onProgress({ current: done, total: found.items.length, status: client ? '正在判断并保存图片…' : '正在保存图片…', saved: result.saved })
    }
  }
  const watch = setInterval(() => { if (stopped()) abort.abort() }, 200)
  const settled = await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, found.items.length) }, worker)).finally(() => clearInterval(watch))
  if (client) { result.model = client.usedModels.join(' → '); result.fallbackReason = client.fallbackReason }
  if (stopped()) return { ...result, stopped: true }

  // 并发 worker 中只有第一个错误是原因，其余是随之而来的中止。
  const failure = settled.map((entry) => entry.status === 'rejected' ? entry.reason : null).find((reason) => reason && reason?.name !== 'AbortError')
  for (let i = 0; i < rows.length; i += 1) {
    const { post } = found.items[i]
    rows[i] ??= ['', post.nickname || post.username, stamp(post.createTime, ' ').replace(/\.(\d\d)\.(\d\d)$/, ':$1:$2'), post.contentDesc || '', '未处理', '']
  }
  const list = join(root, '图片清单.csv')
  control.recordCreatedFile?.(list)
  await writeFile(list, toCsv([['文件', '发布者', '发布时间', '动态文字', '状态', '匹配度'], ...rows]), 'utf8')
  if (stopped()) return { ...result, stopped: true }
  if (failure) return { ...result, success: false, error: `${failure instanceof Error ? failure.message : String(failure)}。已保存的图片保留在导出文件夹中。` }
  return result
}
