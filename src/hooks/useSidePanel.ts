import { useEffect, useState } from 'react'

const storageKey = (id: string, narrow: boolean) => `weport.${id}.${narrow ? 'narrow' : 'wide'}`

/** The user's own choice for this window size wins; until there is one, narrow windows start closed. */
function readOpen(id: string, narrow: boolean): boolean {
  let saved: string | null = null
  try { saved = localStorage.getItem(storageKey(id, narrow)) } catch { /* storage unavailable */ }
  return saved ? saved === 'open' : !narrow
}

/**
 * Open state of a side panel, remembered separately for wide and narrow windows:
 * closing it to make room in a small window must not close it in a large one.
 */
export function useSidePanel(id: string, narrowQuery: string): [boolean, () => void] {
  const [narrow, setNarrow] = useState(() => matchMedia(narrowQuery).matches)
  const [open, setOpen] = useState(() => readOpen(id, narrow))
  useEffect(() => {
    const media = matchMedia(narrowQuery)
    const onChange = () => { setNarrow(media.matches); setOpen(readOpen(id, media.matches)) }
    // Effects are detached while the page is hidden, so the window may have crossed the
    // breakpoint in the meantime.
    onChange()
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [id, narrowQuery])
  const toggle = () => {
    const next = !open
    setOpen(next)
    try { localStorage.setItem(storageKey(id, narrow), next ? 'open' : 'closed') } catch { /* storage unavailable */ }
  }
  return [open, toggle]
}
