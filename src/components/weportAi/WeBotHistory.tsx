import { useEffect, useState } from 'react'
import { Timer } from 'lucide-react'
import { WorkspaceDialog } from '../ui/WorkspaceDialog'
import ChatHistoryCard from './ChatHistoryCard'
import AiMarkdown from './AiMarkdown'
import AttachedChats from './AttachedChats'
import './workspaceControls.css'
import { formatDuration, formatStamp, runStatusLabel } from '../../utils/weBotFormat'
import './weBotHistory.css'

type Transcript = Awaited<ReturnType<Window['electronAPI']['weBot']['getTranscript']>>

export default function WeBotHistory({ run, onClose, onOpenInAi }: {
  run: WeBotRun
  onClose: () => void
  onOpenInAi: (chatId: string) => void
}) {
  const [transcript, setTranscript] = useState<Transcript>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [opening, setOpening] = useState(false)
  const api = window.electronAPI.weBot

  useEffect(() => {
    let active = true
    let timer: number | undefined
    let chatId: string | undefined
    const load = async () => {
      try {
        if (!chatId) {
          const chats = await api.listTranscripts(run.taskId)
          chatId = chats.find(item => item.invocation?.runId === run.id)?.id
        }
        const result = chatId ? await api.getTranscript(chatId) : null
        if (active) { setTranscript(result); setError('') }
      } catch (failure) {
        if (active) setError(String(failure))
      } finally {
        if (active) {
          setLoading(false)
          if (run.status === 'running') timer = window.setTimeout(load, 2000)
        }
      }
    }
    void load()
    return () => { active = false; window.clearTimeout(timer) }
  }, [api, run.id, run.taskId, run.status])

  const open = async () => {
    if (!transcript) return
    setOpening(true)
    setError('')
    try { onOpenInAi(await api.openTranscriptInAi(transcript.chat.id)) }
    catch (failure) { setError(String(failure)); setOpening(false) }
  }

  return <WorkspaceDialog title={run.taskTitle} icon={<Timer size={16} />} className="webot-history" onClose={onClose}
    actions={transcript && <button type="button" className="primary-btn" disabled={opening} onClick={() => void open()}>在 WeportAI 中打开</button>}>
    <p className="ui-help">{formatStamp(run.startedAt)} · {runStatusLabel(run.status)} · {formatDuration(run.durationMs)}</p>
    <div className="webot-transcript">
      {error ? <p className="wp-error" role="alert">{error}</p> : null}
      {run.error ? <p className="wp-error">{run.error}</p> : null}
      {loading ? <p role="status">正在读取运行对话…</p> : null}
      {!loading && !transcript && !error ? <p>{run.status === 'running' ? '正在等待任务写入对话…' : '这次运行没有保存对话。'}</p> : null}
      {transcript?.messages.filter(message => message.role !== 'tool').map(message => (
        <article key={message.id} className={`webot-transcript-${message.role}`}>
          <div className="webot-transcript-meta">{message.role === 'user' ? '任务' : '助手'} · {formatStamp(message.createdAt)}</div>
          {message.content ? <AiMarkdown text={message.content} /> : null}
          {message.role === 'user' && !message.content && message.context ? <details><summary>查看附加的原文</summary><pre translate="no">{message.context}</pre></details> : null}
          <AttachedChats references={message.references} contextRange={message.contextRange} />
          {message.toolCalls?.map(call => call.history ? <ChatHistoryCard key={call.id} history={call.history} /> : null)}
          {message.incomplete ? <span className="ai-answer-incomplete">回答未完成</span> : null}
          {message.reasoning ? <details><summary>思考过程</summary><AiMarkdown text={message.reasoning} /></details> : null}
          {message.toolCalls?.map(call => <details key={call.id}><summary>{call.friendly || call.name}</summary>
            <pre>{JSON.stringify(call.args, null, 2)}{call.result ? `\n${call.result}` : ''}</pre>
          </details>)}
        </article>
      ))}
      {run.status === 'running' && transcript ? <p role="status">任务仍在执行，完成后记录会自动更新。</p> : null}
    </div>
  </WorkspaceDialog>
}
