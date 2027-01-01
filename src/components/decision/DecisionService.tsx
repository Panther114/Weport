import { useEffect, useState } from 'react'

export type DecisionServiceStatus = Awaited<ReturnType<Window['electronAPI']['decision']['status']>>

export function useDecisionStatus(): DecisionServiceStatus | null {
  const [status, setStatus] = useState<DecisionServiceStatus | null>(null)
  useEffect(() => {
    let active = true
    const load = () => window.electronAPI.decision.status().then(value => { if (active) setStatus(value) })
      .catch(() => { if (active) setStatus({ mode: 'auto', provider: '', model: '', hasKey: false, error: '无法读取决策模型配置' }) })
    void load()
    window.addEventListener('decision-settings-changed', load)
    return () => { active = false; window.removeEventListener('decision-settings-changed', load) }
  }, [])
  return status
}

/** 说明内容会发到哪里、由哪个模型判断。两个入口共用，措辞必须一致。 */
export function DecisionNotice({ status, content }: { status: DecisionServiceStatus | null; content: 'images' | 'messages' }) {
  if (status?.error) return <p role="alert" className="decision-warning">{status.error}</p>
  if (!status) return <p className="ui-help">正在读取决策模型…</p>
  if (status.mode === 'profile' || status.mode === 'native') return (
    <p className="ui-help decision-notice">
      <b translate="no">{status.provider} · {status.model}</b>{' '}
      {content === 'images'
        ? '缩小后的图片和筛选条件将发送到此服务。模型须支持图片输入。'
        : '所选文字消息和判断条件将发送到此服务，已锁定的聊天与消息除外。'}
      服务不可用时不会切换到其他提供商。
    </p>
  )
  return (
    <p className="ui-help decision-notice">
      {content === 'images' ? '图片会缩小后发送到 OpenCode 判断，不发送动态文字与发布者。' : '所选范围内的文字消息会发送到 OpenCode 判断，已锁定的聊天与消息除外。'}
      {status && (status.hasKey
        ? `使用已保存的 OpenCode 密钥与 ${status.model}，不可用时改用免费模型 ${status.freeModel}。`
        : `尚未保存 OpenCode 密钥，将使用免费模型 ${status.freeModel}。`)}
    </p>
  )
}

export const STRICTNESS = [
  { value: 0.3, label: '宽松' },
  { value: 0.5, label: '标准' },
  { value: 0.8, label: '严格' },
] as const
