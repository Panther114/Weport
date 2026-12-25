import { CalendarRange, Newspaper, User, Users, X } from 'lucide-react'
import type { MessageAttachments } from '../../../electron/services/ai/messageAttachments'
import { referenceKindLabel, type ChatReference } from '../../utils/mentionTrigger'

const KIND_ICON = { group: Users, private: User, official: Newspaper }

const day = (ms: number) => {
  const date = new Date(ms)
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-')
}

/** Conversations attached to a message: removable above the input, read-only once sent. */
export default function AttachedChats({ references = [], contextRange, className = '', onRemove }: Pick<MessageAttachments, 'references' | 'contextRange'> & {
  className?: string
  onRemove?: (reference: ChatReference) => void
}) {
  if (!references.length && !contextRange) return null
  return <div className={`ai-attached ${className}`.trim()} role="group" aria-label="附加的会话">
    {references.map(reference => {
      const Icon = KIND_ICON[reference.kind] || User
      return <span className="ai-attached-chat" key={reference.id} title={reference.label}>
        <span className="ai-attached-icon" aria-hidden="true"><Icon size={13} /></span>
        <span className="ai-attached-name" translate="no">{reference.label}</span>
        <span className="ai-attached-kind">{referenceKindLabel(reference.kind)}</span>
        {onRemove && <button type="button" onClick={() => onRemove(reference)} aria-label={`移除引用 ${reference.label}`}><X size={11} /></button>}
      </span>
    })}
    {contextRange && <span className="ai-attached-chat">
      <span className="ai-attached-icon" aria-hidden="true"><CalendarRange size={13} /></span>
      <span className="ai-attached-name" translate="no">{day(contextRange.from)} – {day(contextRange.to)}</span>
    </span>}
  </div>
}
