import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { CheckCircle2, Info, X, XCircle } from 'lucide-react'

type Kind = 'ok' | 'err' | 'info'
type Options = { key?: string; action?: { label: string; run: () => void } }
type Toast = Options & { id: number; kind: Kind; title: string; body?: string; duration: number }

let items: Toast[] = []
let sequence = 0
const listeners = new Set<() => void>()
const snapshot = () => items
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function publish(next: Toast[]) {
  items = next
  listeners.forEach(listener => listener())
}

export function pushToast(kind: Kind, title: string, body?: string, duration = kind === 'err' ? 8500 : kind === 'ok' ? 3200 : 5200, options: Options = {}) {
  if (!title.trim()) return
  const key = options.key || JSON.stringify([kind, title, body])
  const toast = { ...options, key, kind, title, body, duration, id: ++sequence }
  publish([...items.filter(item => item.key !== key).slice(-3), toast])
}

function ToastCard({ item }: { item: Toast }) {
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const remaining = useRef(item.duration)
  const paused = hover || focused
  useEffect(() => {
    if (leaving) {
      const id = window.setTimeout(() => publish(items.filter(t => t.id !== item.id)), 230)
      return () => window.clearTimeout(id)
    }
    if (paused) return
    const start = performance.now()
    const timer = window.setTimeout(() => setLeaving(true), remaining.current)
    return () => {
      window.clearTimeout(timer)
      remaining.current = Math.max(0, remaining.current - (performance.now() - start))
    }
  }, [item.id, paused, leaving])
  const Icon = item.kind === 'err' ? XCircle : item.kind === 'ok' ? CheckCircle2 : Info
  return <div className={leaving ? 'toast leaving' : 'toast'} data-kind={item.kind} data-notice={item.key}
    role={item.kind === 'err' ? 'alert' : 'status'}
    onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
    onFocus={() => setFocused(true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false) }}>
    <span className="toast-icon"><Icon size={16} /></span>
    <div className="toast-copy">
      <h4>{item.title}</h4>
      {item.body && <p>{item.body}</p>}
      {item.action && <button type="button" className="chip" onClick={() => { setLeaving(true); item.action?.run() }}>{item.action.label}</button>}
    </div>
    <button className="toast-close" type="button" aria-label="关闭提示" onClick={() => setLeaving(true)}><X size={14} /></button>
  </div>
}

export default function ToastStack() {
  const list = useSyncExternalStore(subscribe, snapshot)
  return createPortal(<div className="toast-stack">{list.map(item => <ToastCard key={item.id} item={item} />)}</div>, document.body)
}
