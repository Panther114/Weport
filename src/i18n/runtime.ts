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

  constructor(catalog: Catalog) {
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
    if (exact) result = lead + exact + tail
    else {
      for (const pattern of this.patterns) {
        const match = pattern.regex.exec(trimmed)
        if (!match) continue
        // Interpolated parts that are themselves interface text are translated too.
        const parts = match.slice(1).map((part) => this.translate(part) ?? part)
        result = lead + pattern.render(parts) + tail
        break
      }
    }
    if (this.cache.size > 20000) this.cache.clear()
    this.cache.set(text, result)
    return result
  }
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
  if (skipped(element)) return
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
    if ((root as Element).closest(SKIP_SELECTOR)) return
    translateAttributes(root as Element, translator)
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      if (node.nodeType === Node.ELEMENT_NODE && (node as Element).matches(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT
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
  const translator = new Translator(catalog)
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
