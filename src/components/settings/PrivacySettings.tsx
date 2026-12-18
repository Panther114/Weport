import { useCallback, useEffect, useState } from 'react'
import { Lock, LockOpen, MessageSquare } from 'lucide-react'
import './settingsManagement.css'

type LockList = NonNullable<Awaited<ReturnType<Window['electronAPI']['privacy']['list']>>>

export interface PrivacySettingsProps {
  /** 打开一个锁定的聊天（最新消息）或跳到某条锁定的消息。 */
  onOpen?: (target: { sessionId: string; sessionName: string; localId?: string; createTime?: number }) => void
}

function formatDate(ms: number): string {
  return ms ? new Date(ms).toLocaleDateString('zh-CN') : ''
}

/** v1.3.5 锁定：设置 → 隐私 → 已锁定。锁定的聊天不在任何列表里出现，这里是唯一的入口。 */
function LockedItems({ onOpen }: PrivacySettingsProps) {
  const [data, setData] = useState<LockList | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const api = window.electronAPI?.privacy

  const refresh = useCallback(async () => {
    if (!api) return
    const result = await api.list()
    if (result?.success === false) setError(result.error || '无法读取锁定列表')
    else { setError(''); setData(result) }
  }, [api])

  useEffect(() => {
    void refresh()
    return api?.onChanged(() => void refresh())
  }, [api, refresh])

  const act = async (action: () => Promise<{ success: boolean; error?: string }>) => {
    setBusy(true)
    try {
      const result = await action()
      if (!result?.success) setError(result?.error || '操作没有完成，请重试')
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  if (!api) return null
  const sessions = data?.sessions || []
  const messages = data?.messages || []

  return (
    <section className="panel v13-controls settings-management">
      <div className="panel-head"><h2><Lock size={15} />已锁定</h2></div>
      <p className="hint">
        锁定的聊天不会出现在会话列表中；锁定的聊天与消息不会被 WeportAI、WeBot、WeClone、搜索、分析、导出或外部工具（MCP、HTTP）读取。
        在阅读器中，可以通过工具栏的「锁定」锁定整个聊天，通过消息时间旁的操作菜单锁定单条消息。
      </p>
      <p className="hint">锁定不是密码保护：能打开 Weport 的人都可以在这里解除锁定。微信中的原始记录不会被修改。</p>
      {error ? <p className="hint" role="alert">{error}</p> : null}

      <h3 className="settings-subhead">聊天</h3>
      {sessions.length ? (
        <ul className="settings-grant-list">
          {sessions.map((session) => (
            <li key={session.id}>
              <div>
                <strong translate="no">{session.name || session.id}</strong>
                <span>{formatDate(session.lockedAt)} 锁定</span>
              </div>
              <div className="settings-action-row">
                {onOpen ? (
                  <button type="button" className="ghost-btn" disabled={busy} onClick={() => onOpen({ sessionId: session.id, sessionName: session.name || session.id })}>
                    <MessageSquare size={13} />打开
                  </button>
                ) : null}
                <button type="button" className="ghost-btn" disabled={busy} aria-label={`解除锁定 ${session.name || session.id}`}
                  onClick={() => void act(() => api.unlockSessions([session.id]))}>
                  <LockOpen size={13} />解除锁定
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : <p className="hint">没有锁定的聊天。</p>}

      <h3 className="settings-subhead">消息</h3>
      {messages.length ? (
        <ul className="settings-grant-list">
          {messages.map((group) => {
            const name = group.name || group.sessionId
            const latest = [...group.locked].sort((a, b) => b.createTime - a.createTime)[0]
            return (
              <li key={group.sessionId}>
                <div>
                  <strong translate="no">{name}</strong>
                  <span>{group.count} 条已锁定 · 最近一次 {formatDate(group.lastLockedAt)}</span>
                </div>
                <div className="settings-action-row">
                  {onOpen && latest ? (
                    <button type="button" className="ghost-btn" disabled={busy}
                      onClick={() => onOpen({ sessionId: group.sessionId, sessionName: name, localId: latest.localId, createTime: latest.createTime })}>
                      <MessageSquare size={13} />查看
                    </button>
                  ) : null}
                  <button type="button" className="ghost-btn" disabled={busy} aria-label={`解除 ${name} 中全部消息的锁定`}
                    onClick={() => void act(() => api.unlockMessages(group.sessionId))}>
                    <LockOpen size={13} />全部解除
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      ) : <p className="hint">没有锁定的消息。</p>}
    </section>
  )
}

export default function PrivacySettings({ onOpen }: PrivacySettingsProps) {
  return (
    <>
      <LockedItems onOpen={onOpen} />
      <section className="panel">
        <div className="panel-head"><h2>数据使用</h2></div>
        <p>Weport 不收集安装统计，也不会自动上传错误报告、诊断日志或聊天记录。</p>
        <p>聊天阅读、搜索、分析与导出在本机处理。数据库与图片密钥保存在本机配置中。</p>
        <p>启用 AI 功能后，所选模型服务会收到回答所需的聊天内容；连接器会向你配置的第三方服务发送执行任务所需的数据。</p>
        <p>诊断包保存在你选择的位置。问题反馈由你在 GitHub 编辑和提交，提交前请检查内容与截图。</p>
      </section>
    </>
  )
}
