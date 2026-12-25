/**
 * html2canvas reads computed colours and rejects the `color(srgb …)` form that Chromium
 * returns for every `color-mix()` in the theme: one such value makes the whole capture
 * throw. Rewrites them as `rgb()` on the cloned document only,
 * which is also stilled and unscrolled so that the image shows the finished section.
 */
const PROPERTIES = [
  'color', 'background-color', 'background-image', 'box-shadow', 'text-shadow',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'outline-color', 'text-decoration-color', '-webkit-text-stroke-color', 'fill', 'stroke',
]

export function toRgb(value: string): string {
  return value.replace(/color\(srgb\s+([^)]+)\)/g, (_, body: string) => {
    const [channels, alpha] = body.split('/')
    const rgb = channels.trim().split(/\s+/).map((part) => Math.round(Math.min(1, Math.max(0, Number(part) || 0)) * 255))
    return alpha ? `rgba(${rgb.join(', ')}, ${alpha.trim()})` : `rgb(${rgb.join(', ')})`
  })
}

export function prepareCaptureClone(document: Document, root: HTMLElement): void {
  const view = document.defaultView
  if (!view) return
  // The clone restarts entrance animations, and a transition would keep reporting the old
  // colour after it is replaced: both must be off before anything is measured or painted.
  const still = document.createElement('style')
  still.textContent = '*, *::before, *::after { animation: none !important; transition: none !important; }'
  document.head.append(still)
  // Lists that scroll on screen are exported in full.
  for (const element of root.querySelectorAll<HTMLElement>('*')) {
    if (element.scrollHeight <= element.clientHeight + 1) continue
    if (!/auto|scroll/.test(view.getComputedStyle(element).overflowY)) continue
    element.style.maxHeight = 'none'
    element.style.height = 'auto'
    element.style.overflow = 'visible'
  }
  for (const element of [document.documentElement, document.body, root, ...root.querySelectorAll<HTMLElement>('*')]) {
    const style = view.getComputedStyle(element)
    for (const name of PROPERTIES) {
      const value = style.getPropertyValue(name)
      if (value.includes('color(srgb')) element.style.setProperty(name, toRgb(value), 'important')
    }
  }
}
