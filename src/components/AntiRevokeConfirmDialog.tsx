import { ShieldPlus, Undo2 } from 'lucide-react'
import { Avatar } from './Avatar'
import { WorkspaceDialog } from './ui/WorkspaceDialog'
import { isGroupSession } from '../utils/sessionKind'

interface Props {
  install: boolean
  sessions: Array<{ username: string; displayName?: string; avatarUrl?: string }>
  disabled: boolean
  onClose: () => void
  onConfirm: () => void
}

/** 批量开启或关闭防撤回前的确认。单个会话直接执行，不经过这里。 */
export function AntiRevokeConfirmDialog({ install, sessions, disabled, onClose, onConfirm }: Props) {
  const Icon = install ? ShieldPlus : Undo2
  return (
    <WorkspaceDialog
      title={install ? '开启防撤回' : '关闭防撤回'}
      icon={<Icon size={16} />}
      className="anti-revoke-confirm"
      onClose={onClose}
      actions={<>
        <button type="button" className="secondary-btn" onClick={onClose}>取消</button>
        <button type="button" className={install ? 'primary-btn' : 'danger-btn'} disabled={disabled} onClick={onConfirm}>
          {install ? `开启 ${sessions.length} 个会话` : `关闭 ${sessions.length} 个会话`}
        </button>
      </>}
    >
      <p>{install
        ? '以下会话中，对方撤回的消息将继续保留在本机微信中。'
        : '以下会话中，对方之后撤回的消息将不再保留，自动开启也会跳过这些会话。'}</p>
      <ul className="anti-revoke-confirm-list" translate="no">
        {sessions.map((session) => (
          <li key={session.username}>
            <Avatar src={session.avatarUrl} name={session.displayName || session.username} size={24}
              shape={isGroupSession(session.username) ? 'rounded' : 'circle'} />
            <span>{session.displayName || session.username}</span>
          </li>
        ))}
      </ul>
    </WorkspaceDialog>
  )
}
