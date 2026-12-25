/**
 * What the user attached to a message, kept apart from what they typed.
 *
 * `content` is only ever the user's own words. Text written for the model lives in
 * `context` and is joined back by {@link modelContent} when a request is built, so the
 * interface, titles, exports and notes never show it. Pure module: shared with the renderer.
 */
import { sessionKindOf } from '../../../src/utils/sessionKind'

export interface AttachedReference {
  id: string
  label: string
  kind: 'group' | 'private' | 'official'
}

export interface MessageAttachments {
  /** Model-only text sent after `content`. */
  context?: string
  references?: AttachedReference[]
  /** Date range of an attached context preview (milliseconds). */
  contextRange?: { from: number; to: number }
}

function kindOf(id: string): AttachedReference['kind'] {
  return sessionKindOf(id)
}

/** References arrive over IPC: keep only well-formed entries. */
export function normalizeReferences(value: unknown): AttachedReference[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: AttachedReference[] = []
  for (const item of value) {
    const id = String(item?.id || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push({
      id,
      label: String(item.label || id).replace(/\s+/g, ' ').trim() || id,
      kind: ['group', 'private', 'official'].includes(item.kind) ? item.kind : kindOf(id),
    })
  }
  return result
}

export function referenceContext(references: readonly AttachedReference[]): string {
  if (!references.length) return ''
  return ['[Conversations attached by the user. Focus on these first; use the id as sessionId.]',
    ...references.map(reference => `- ${reference.label} (${reference.kind}) = ${reference.id}`)].join('\n')
}

/** The exact user text sent to the provider. */
export function modelContent(message: { content: string; context?: string }): string {
  return [message.content, message.context].filter(Boolean).join('\n\n')
}

const LEGACY_FOCUS = '\n\n（本次聚焦以下会话，请优先分析它们：'
const LEGACY_SNAPSHOT = '\n\nSelected context snapshot: '
/** The complete generated header: text a user happens to paste must not match. */
const SNAPSHOT_HEADER = /^Selected context snapshot: \S+Z\. Requested dates: (\S+Z) to (\S+Z)\. Partial coverage: (?:true|false)\. This is a bounded sample, not complete history\.\n/
const LEGACY_DIGEST = '\n\n只分析以下已限定账号、会话及时间范围的新增证据，不读取其他数据。'
const LEGACY_WEBOT = ['\n\nTriggering message: ', '\n\n本任务限定的会话：\n']

/** `label = id；label = id`. Labels may contain either separator; ids contain neither. */
function parseFocusList(text: string): AttachedReference[] {
  const references: Array<{ id: string; label: string }> = []
  let label = ''
  for (const part of text.split('；')) {
    const entry = label ? `${label}；${part}` : part
    const split = part.lastIndexOf(' = ')
    if (split < 0 || !part.slice(split + 3) || /\s/.test(part.slice(split + 3))) { label = entry; continue }
    references.push({ id: part.slice(split + 3), label: entry.slice(0, entry.lastIndexOf(' = ')) })
    label = ''
  }
  return label ? [] : normalizeReferences(references)
}

/**
 * Up to v1.3.5 the model text was concatenated into `content`. Split it on load.
 * Lossless: `modelContent` of the result equals the stored text, so the provider's
 * cached prefix stays valid.
 */
export function splitLegacyAttachments<T extends { role: string; content: string } & MessageAttachments>(message: T, automation = false): T {
  if (message.role !== 'user' || message.context || typeof message.content !== 'string') return message
  const { content } = message

  const snapshot = content.indexOf(LEGACY_SNAPSHOT)
  const header = snapshot > 0 ? SNAPSHOT_HEADER.exec(content.slice(snapshot + 2, snapshot + 400)) : null
  if (header) {
    const context = content.slice(snapshot + 2)
    const from = Date.parse(header[1]), to = Date.parse(header[2])
    return { ...message, content: content.slice(0, snapshot), context, ...(from && to ? { contextRange: { from, to } } : {}) }
  }

  const focus = content.lastIndexOf(LEGACY_FOCUS)
  if (focus > 0 && content.endsWith('）')) {
    const references = parseFocusList(content.slice(focus + LEGACY_FOCUS.length, -1))
    if (references.length) return { ...message, content: content.slice(0, focus), context: content.slice(focus + 2), references }
  }

  if (automation) {
    // Digest prompts put the task text after the evidence, so the whole prompt is model text.
    if (content.includes(LEGACY_DIGEST)) return { ...message, content: '', context: content }
    const starts = LEGACY_WEBOT.map(marker => content.indexOf(marker)).filter(index => index > 0)
    if (starts.length) {
      const start = Math.min(...starts)
      const context = content.slice(start + 2)
      // These prompts carried names without ids; the name stands in as the key.
      const references = normalizeReferences([...context.matchAll(/^- (.+)（(群聊|公众号|私聊)）$/gm)]
        .map(([, label, kind]) => ({ id: label, label, kind: kind === '群聊' ? 'group' : kind === '公众号' ? 'official' : 'private' })))
      return { ...message, content: content.slice(0, start), context, ...(references.length ? { references } : {}) }
    }
  }
  return message
}
