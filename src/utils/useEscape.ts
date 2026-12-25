import { useEffect, useRef } from 'react'

type Entry = { run: () => void }

/** Open layers, oldest first. Escape closes only the most recently opened one. */
const layers: Entry[] = []

function onKeyDown(event: KeyboardEvent) {
  // An input that handled Escape itself, an IME candidate list and a native modal
  // `<dialog>` (which raises its own `cancel`) all take precedence.
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
  if (document.querySelector('dialog[open]')) return
  const top = layers[layers.length - 1]
  if (!top) return
  event.preventDefault()
  top.run()
}

/** 按 Esc 关闭最上面的一层（对话框、浮层、菜单共用）。 */
export const useEscape = (onEscape: () => void, enabled = true) => {
  const latest = useRef(onEscape)
  useEffect(() => { latest.current = onEscape })
  useEffect(() => {
    if (!enabled) return
    const entry: Entry = { run: () => latest.current() }
    if (layers.length === 0) window.addEventListener('keydown', onKeyDown)
    layers.push(entry)
    return () => {
      layers.splice(layers.indexOf(entry), 1)
      if (layers.length === 0) window.removeEventListener('keydown', onKeyDown)
    }
  }, [enabled])
}
