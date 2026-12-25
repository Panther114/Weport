import { useEffect, useState } from 'react'

export type DecisionServiceStatus = Awaited<ReturnType<Window['electronAPI']['decision']['status']>>

export function useDecisionStatus(): DecisionServiceStatus | null {
  const [status, setStatus] = useState<DecisionServiceStatus | null>(null)
  useEffect(() => {
    let active = true
    window.electronAPI.decision.status().then((value) => { if (active) setStatus(value) }).catch(() => undefined)
    return () => { active = false }
  }, [])
  return status
}

/** 说明内容会发到哪里、由哪个模型判断。两个入口共用，措辞必须一致。 */
export function DecisionNotice({ status, content }: { status: DecisionServiceStatus | null; content: 'images' | 'messages' }) {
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
