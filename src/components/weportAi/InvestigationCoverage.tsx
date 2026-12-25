import { formatDateTime } from '../../utils/clockTime'
import '../v13Controls.css'
import { useMemo } from 'react'
import { latestInvestigationCoverage } from './coverageState'

interface Step { toolCalls?: Array<{ name: string; result?: string }> }
export default function InvestigationCoverage({ messages }: { messages: Step[] }) {
  const coverage = useMemo(() => latestInvestigationCoverage(messages), [messages])
  if (!coverage) return <section className="ai-inspector-empty"><h3>读取记录</h3><p>AI 读取聊天后，这里会显示读取了哪些内容。</p></section>
  const time = (value: unknown, seconds = false) => typeof value === 'number' && value > 0 ? formatDateTime(value * (seconds ? 1000 : 1)) : '未限定'
  const data = coverage.data
  return <section className="ai-investigation-coverage v13-controls" aria-label="AI 读取过的聊天范围">
    <h3>最近一次读取的内容</h3>
    {coverage.kind === 'page' ? <>
      <p>最近读取页：{data.returned} 条，偏移 {data.offset}。{data.error ? '读取失败，结果可能不完整。' : data.hasMore ? '仍有内容未读取。' : '已读取到范围末尾。'}</p>
      <p>请求：{time(data.requestedStart, true)} – {time(data.requestedEnd, true)}</p>
      <p>实际读取：{time(data.inspectedStart, true)} – {time(data.inspectedEnd, true)}；快照 {time(data.snapshotTime)}。</p>
      <p>仅表示本次读取的范围。</p>
    </> : coverage.kind === 'sample' ? <>
      <p>抽样结果： {data.returned} 条，快照 {time(data.snapshotTime)}；可能不完整。</p>
      <p>请求：{time(data.requestedStart, true)} – {time(data.requestedEnd, true)}。{data.truncated ? '仍有未返回消息。' : ''}</p>
      {data.failedWindows?.length ? <p>读取失败的窗口：{data.failedWindows.length} 个。失败不等于没有消息。</p> : null}
    </> : coverage.kind === 'images' ? <>
      <p>图片扫描：{data.scanned ?? 0} 条消息，选中 {data.returned ?? 0} 张，附上 {data.attached ?? 0} 张。{data.hasMore || !data.complete ? '仍有未检查或不可用的来源。' : '已读取所选范围。'}</p>
      <p>部分图片不可用，无法判断其内容。快照 {time(data.snapshotTime)}。</p>
    </> : coverage.kind === 'aggregate' ? <>
      <p>统计结果：{time(data.snapshotTime)}。{data.mayUseStaleCache ? '结果可能使用缓存。' : ''}统计不能替代消息原文证据。</p>
      {data.missingSessions?.length ? <p>未取得统计的会话：{data.missingSessions.length} 个。</p> : null}
      {data.error ? <p>统计失败，结果可能不完整。</p> : null}
    </> : coverage.kind === 'search' ? <>
      <p>搜索索引：{data.indexedDocuments} 条消息；建立于 {time(data.indexedAt)}。{data.stale ? '索引不是最新的。' : ''}</p>
      <p>{data.complete && !data.truncated ? '已检查全部搜索结果。' : '本次结果可能不完整。'} 搜索结果不代表已读取全部原文。</p>
      {Array.isArray(data.failedTables) && data.failedTables.length ? <p>未完成来源：{data.failedTables.join('、')}</p> : null}
    </> : <p>无法确认本次读取的范围，结果可能不完整。</p>}
  </section>
}
