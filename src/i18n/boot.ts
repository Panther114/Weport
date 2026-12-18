/**
 * Starts the interface language for a window. Chinese (the default) loads nothing.
 *
 * The chosen language is mirrored in localStorage so a non-Chinese window can stay
 * hidden for the few milliseconds until its catalog is applied, instead of flashing
 * Chinese first. The config value stays the source of truth.
 */
const STORAGE_KEY = 'weport.uiLanguage'

export function bootLanguage(): void {
  let cached = ''
  try { cached = localStorage.getItem(STORAGE_KEY) || '' } catch { /* storage unavailable */ }
  const hide = cached !== '' && cached !== 'zh-CN'
  const root = document.documentElement
  if (hide) root.style.visibility = 'hidden'
  const reveal = () => { if (hide) root.style.visibility = '' }
  const safety = window.setTimeout(reveal, 1500)
  void Promise.resolve(window.electronAPI?.config?.get('language'))
    .then(async (value) => {
      const language = String(value || 'zh-CN')
      try { localStorage.setItem(STORAGE_KEY, language) } catch { /* ignore */ }
      if (language === 'zh-CN') return
      // Wait one frame so React has committed the first render before translating it.
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
      const runtime = await import('./runtime')
      await runtime.applyLanguage(runtime.normalizeLanguage(language))
    })
    .catch(() => undefined)
    .finally(() => { window.clearTimeout(safety); reveal() })
}

/** Called by Settings after saving a new language. */
export async function switchLanguage(language: string): Promise<boolean> {
  try { localStorage.setItem(STORAGE_KEY, language) } catch { /* ignore */ }
  const runtime = await import('./runtime')
  return runtime.applyLanguage(runtime.normalizeLanguage(language))
}
