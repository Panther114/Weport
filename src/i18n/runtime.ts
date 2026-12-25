/**
 * Interface language (v1.3.5).
 *
 * The interface is written in Chinese and stays Chinese in the source. Another language
 * is applied after rendering: rendered text and the `title` / `placeholder` /
 * `aria-label` / `alt` attributes are replaced by exact match (`strings`) or by template
 * (`patterns`, `{0}`… for the interpolated parts). The catalogs are produced by
 * `scripts/i18n-extract.mjs` and translated per language in `./locales/<lang>.json`.
 *
 * Rules:
 * - **Chinese costs nothing.** With `zh-CN` nothing is installed and no catalog is loaded.
 * - **User content is never translated.** Anything inside `[translate="no"]` (chat
 *   messages, names, AI replies, notes, search snippets) is skipped.
 * - **Switching back restores the original text** (originals are kept per node).
 */
import { parsePattern, type CompiledPattern } from './patterns'

export type UiLanguage = 'zh-CN' | 'zh-TW' | 'en' | 'ja' | 'ko' | 'es' | 'fr' | 'de' | 'ru'

export const UI_LANGUAGES: Array<{ id: UiLanguage; label: string; machine: boolean }> = [
  { id: 'zh-CN', label: '简体中文', machine: false },
  { id: 'en', label: 'English', machine: false },
  { id: 'zh-TW', label: '繁體中文', machine: true },
  { id: 'ja', label: '日本語', machine: true },
  { id: 'ko', label: '한국어', machine: true },
  { id: 'es', label: 'Español', machine: true },
  { id: 'fr', label: 'Français', machine: true },
  { id: 'de', label: 'Deutsch', machine: true },
  { id: 'ru', label: 'Русский', machine: true },
]

export function normalizeLanguage(value: unknown): UiLanguage {
  const id = String(value || '').trim()
  return (UI_LANGUAGES.find((item) => item.id === id)?.id) ?? 'zh-CN'
}

export interface Catalog {
  strings: Record<string, string>
  patterns: Record<string, string>
}

const CJK = /[\u3400-\u9fff]/
const ATTRIBUTES = ['title', 'placeholder', 'aria-label', 'alt'] as const
/** Elements whose own attributes (a textarea's placeholder) are still interface text. */
const EDITABLE_SELECTOR = 'textarea, [contenteditable="true"]'
const SKIP_ATTRIBUTES_SELECTOR = '[translate="no"], script, style'
const SEPARATOR = ' · '
const SKIP_SELECTOR = '[translate="no"], script, style, textarea, code, pre, [contenteditable="true"]'

const loaders = import.meta.glob<{ default: Catalog }>('./locales/*.json')

export async function loadCatalog(language: UiLanguage): Promise<Catalog | null> {
  if (language === 'zh-CN') return null
  const load = loaders[`./locales/${language}.json`]
  if (!load) return null
  try {
    return (await load()).default
  } catch {
    return null
  }
}

export class Translator {
  private readonly strings: Map<string, string>
  private readonly patterns: CompiledPattern[]
  private readonly cache = new Map<string, string | null>()

  constructor(catalog: Catalog, private readonly language: UiLanguage = 'en') {
    this.strings = new Map(Object.entries(catalog.strings || {}).filter(([, value]) => Boolean(value)))
    this.patterns = Object.entries(catalog.patterns || {})
      .filter(([, value]) => Boolean(value))
      .map(([source, target]) => parsePattern(source, target))
      .filter((item): item is CompiledPattern => item !== null)
      // Longer literal text first: the most specific template wins.
      .sort((a, b) => b.literalLength - a.literalLength)
  }

  /** Translation of one rendered string, or `null` when the catalog has none. */
  translate(text: string): string | null {
    if (!text || !CJK.test(text)) return null
    const cached = this.cache.get(text)
    if (cached !== undefined) return cached
    const trimmed = text.trim()
    const lead = text.slice(0, text.length - text.trimStart().length)
    const tail = text.slice(trimmed.length + lead.length)
    let result: string | null = null
    const exact = this.strings.get(trimmed) ?? this.strings.get(trimmed.replace(/\s+/g, ' '))
    const body = formatLocalized(trimmed, this.language) ?? exact ?? this.translateTemplate(trimmed)
    if (body) result = lead + body + tail
    if (this.cache.size > 20000) this.cache.clear()
    this.cache.set(text, result)
    return result
  }

  private translateTemplate(text: string): string | null {
    const separators = text.split(SEPARATOR).length - 1
    // `已选 3 个 · 显示 8 个` is two labels. A template that does not contain the separator
    // itself (`已选 {0}`) must not swallow the second one as its placeholder.
    const own = this.matchPattern(text, (count) => count === separators)
    if (own || separators === 0) return own
    const pieces = text.split(SEPARATOR).map((piece) => (CJK.test(piece) ? this.translate(piece) : piece))
    if (pieces.every((piece) => piece !== null)) return pieces.join(SEPARATOR)
    return this.matchPattern(text, (count) => count !== separators)
  }

  private matchPattern(text: string, accepts: (separators: number) => boolean): string | null {
    for (const pattern of this.patterns) {
      if (!accepts(pattern.separators)) continue
      const match = pattern.regex.exec(text)
      if (!match) continue
      // Interpolated parts that are themselves interface text are translated too.
      return pattern.render(match.slice(1).map((part) => this.translate(part) ?? part))
    }
    return null
  }
}

/** Dates, clock times and counts in 万 follow the target language's own format, not a phrase. */
function formatLocalized(text: string, language: UiLanguage): string | null {
  const count = /^([\d.,]+)\s*万$/.exec(text)
  if (count) {
    const value = Number(count[1].replace(/,/g, '')) * 10000
    return Number.isFinite(value) ? new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 1 }).format(value) : null
  }
  const clock = /^(上午|下午)\s*(\d{1,2}):(\d{2})$/.exec(text)
  if (clock) {
    const hour = (Number(clock[2]) % 12) + (clock[1] === '下午' ? 12 : 0)
    return new Intl.DateTimeFormat(language, { hour: 'numeric', minute: '2-digit' }).format(new Date(2000, 0, 1, hour, Number(clock[3])))
  }
  const date = /^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日(?:\s*(?:星期|周)[一二三四五六日天])?(?:\s+(\d{1,2}:\d{2}(?::\d{2})?))?$/.exec(text)
  if (date) {
    const [, year, month, day, time] = date
    // Without a year, 29 February still has to exist.
    const formatted = new Intl.DateTimeFormat(language, { ...(year ? { year: 'numeric' as const } : {}), month: 'short', day: 'numeric' })
      .format(new Date(Number(year || 2000), Number(month) - 1, Number(day)))
    return time ? `${formatted} ${time}` : formatted
  }
  return null
}

type Replacement = { source: string; rendered: string }
const originalText = new WeakMap<Text, Replacement>()
const originalAttributes = new WeakMap<Element, Map<string, Replacement>>()

let active: { translator: Translator; observer: MutationObserver; titleTimer: number } | null = null
let applying = false

function skipped(node: Node): boolean {
  const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement
  return !element || Boolean(element.closest(SKIP_SELECTOR))
}

function translateTextNode(node: Text, translator: Translator): void {
  const current = node.nodeValue || ''
  if (originalText.get(node)?.rendered === current) return
  originalText.delete(node)
  if (!CJK.test(current) || skipped(node)) return
  const next = translator.translate(current)
  if (next === null || next === current) return
  originalText.set(node, { source: current, rendered: next })
  node.nodeValue = next
}

function translateAttributes(element: Element, translator: Translator): void {
  if (element.closest(SKIP_ATTRIBUTES_SELECTOR)) return
  for (const name of ATTRIBUTES) {
    const current = element.getAttribute(name)
    if (originalAttributes.get(element)?.get(name)?.rendered === current) continue
    originalAttributes.get(element)?.delete(name)
    if (!current || !CJK.test(current)) continue
    const next = translator.translate(current)
    if (next === null || next === current) continue
    let saved = originalAttributes.get(element)
    if (!saved) { saved = new Map(); originalAttributes.set(element, saved) }
    saved.set(name, { source: current, rendered: next })
    element.setAttribute(name, next)
  }
}

function translateTree(root: Node, translator: Translator): void {
  if (root.nodeType === Node.TEXT_NODE) { translateTextNode(root as Text, translator); return }
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return
  if (root.nodeType === Node.ELEMENT_NODE) {
    if ((root as Element).closest(SKIP_SELECTOR)) {
      if ((root as Element).matches(EDITABLE_SELECTOR)) translateAttributes(root as Element, translator)
      return
    }
    translateAttributes(root as Element, translator)
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      if (node.nodeType === Node.ELEMENT_NODE && (node as Element).matches(SKIP_SELECTOR)) {
        if ((node as Element).matches(EDITABLE_SELECTOR)) translateAttributes(node as Element, translator)
        return NodeFilter.FILTER_REJECT
      }
      return NodeFilter.FILTER_ACCEPT
    },
  })
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) translateTextNode(node as Text, translator)
    else translateAttributes(node as Element, translator)
  }
}

function translateTitle(translator: Translator): void {
  const next = translator.translate(document.title)
  if (next && next !== document.title) document.title = next
}

/** Applies `catalog` to the whole document and keeps it applied as React re-renders. */
export function installTranslator(catalog: Catalog, language: UiLanguage): void {
  uninstallTranslator()
  const translator = new Translator(catalog, language)
  document.documentElement.lang = language
  const observer = new MutationObserver((records) => {
    if (applying) return
    applying = true
    try {
      for (const record of records) {
        if (record.type === 'characterData') translateTextNode(record.target as Text, translator)
        else if (record.type === 'attributes') translateAttributes(record.target as Element, translator)
        else record.addedNodes.forEach((node) => translateTree(node, translator))
      }
    } finally {
      applying = false
    }
  })
  applying = true
  try { translateTree(document.body, translator) } finally { applying = false }
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...ATTRIBUTES] })
  translateTitle(translator)
  const titleTimer = window.setInterval(() => translateTitle(translator), 2000)
  active = { translator, observer, titleTimer }
}

/** Restores every original string and stops translating. */
export function uninstallTranslator(): void {
  if (!active) return
  active.observer.disconnect()
  window.clearInterval(active.titleTimer)
  active = null
  // Only nodes still in the document matter; detached ones are garbage-collected with
  // their WeakMap entries.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      const original = originalText.get(node as Text)
      if (original && node.nodeValue === original.rendered) node.nodeValue = original.source
      originalText.delete(node as Text)
    } else {
      const saved = originalAttributes.get(node as Element)
      if (saved) {
        const element = node as Element
        for (const [name, value] of saved) {
          if (element.getAttribute(name) === value.rendered) element.setAttribute(name, value.source)
        }
        originalAttributes.delete(element)
      }
    }
  }
  document.documentElement.lang = 'zh-CN'
}

/** Translation for text built outside the DOM (toasts are DOM too; this is for `confirm()` etc.). */
export function translateNow(text: string): string {
  return active?.translator.translate(text) ?? text
}

let current: UiLanguage = 'zh-CN'
export function currentLanguage(): UiLanguage {
  return current
}

/** Loads and applies a language; `zh-CN` removes any translation. Returns false if the catalog is missing. */
export async function applyLanguage(language: UiLanguage): Promise<boolean> {
  const normalized = normalizeLanguage(language)
  current = normalized
  if (normalized === 'zh-CN') { uninstallTranslator(); return true }
  const catalog = await loadCatalog(normalized)
  if (current !== normalized) return true
  if (!catalog) { uninstallTranslator(); return false }
  installTranslator(catalog, normalized)
  return true
}
