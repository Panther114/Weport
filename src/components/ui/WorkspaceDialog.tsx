import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'

interface WorkspaceDialogProps {
  title: string
  icon?: ReactNode
  onClose: () => void
  closeDisabled?: boolean
  className?: string
  children: ReactNode
  actions?: ReactNode
}

export function WorkspaceDialog({ title, icon, onClose, closeDisabled, className, children, actions }: WorkspaceDialogProps) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  return createPortal(
    <dialog ref={dialogRef} className={className ? 'ui-dialog ' + className : 'ui-dialog'} aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault()
        if (!closeDisabled) onClose()
      }}
      onClick={event => {
        if (closeDisabled || event.target !== event.currentTarget) return
        const bounds = event.currentTarget.getBoundingClientRect()
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose()
      }}
    >
      <header className="ui-dialog-head">
        <h2 id={titleId}>{icon}{title}</h2>
        <button type="button" className="icon-btn-ghost" aria-label="关闭" disabled={closeDisabled} onClick={onClose}><X size={16} /></button>
      </header>
      <div className="ui-dialog-body">{children}</div>
      {actions && <footer className="ui-dialog-actions">{actions}</footer>}
    </dialog>,
    document.body,
  )
}
