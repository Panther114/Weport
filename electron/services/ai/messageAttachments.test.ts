import { describe, expect, it } from 'vitest'
import { modelContent, normalizeReferences, referenceContext, splitLegacyAttachments, type MessageAttachments } from './messageAttachments'

const user = (content: string): { role: string; content: string } & MessageAttachments => ({ role: 'user', content })

describe('message attachments', () => {
  it('separates stored focus instructions from the words the user typed, without changing the wire text', () => {
    const stored = 'find the links\n\n（本次聚焦以下会话，请优先分析它们：A| B = C（组） = 123@chatroom；公告 = gh_news；Friend = wxid_a）'
    const message = splitLegacyAttachments(user(stored))
    expect(message).toMatchObject({ content: 'find the links', references: [
      { id: '123@chatroom', label: 'A| B = C（组）', kind: 'group' }, { id: 'gh_news', label: '公告', kind: 'official' }, { id: 'wxid_a', label: 'Friend', kind: 'private' }] })
    expect(modelContent(message)).toBe(stored)
    expect(splitLegacyAttachments(message)).toBe(message)
  })
  it('separates an attached context preview and keeps its dates', () => {
    const stored = 'summarise\n\nSelected context snapshot: 2026-01-02T00:00:00.000Z. Requested dates: 2026-01-01T00:00:00.000Z to 2026-01-02T00:00:00.000Z. Partial coverage: false. This is a bounded sample, not complete history.\nline'
    const message = splitLegacyAttachments(user(stored))
    expect(message).toMatchObject({ content: 'summarise', contextRange: { from: Date.UTC(2026, 0, 1), to: Date.UTC(2026, 0, 2) } })
    expect(modelContent(message)).toBe(stored)
  })
  it('separates WeBot dispatch text only in automated runs', () => {
    const stored = 'List deadlines\n\nTriggering message: room · now\nhello\n\n本任务限定的会话：\n- 化学 3 班（群聊）\n请聚焦这些会话（可用 list_sessions 找到对应 id 后读取消息）。'
    const message = splitLegacyAttachments(user(stored), true)
    expect(message).toMatchObject({ content: 'List deadlines', references: [{ label: '化学 3 班', kind: 'group' }] })
    expect(modelContent(message)).toBe(stored)
    expect(splitLegacyAttachments(user(stored)).content).toBe(stored)
  })
  it('treats a stored digest prompt as model text', () => {
    const stored = '整理新增消息。\n\n只分析以下已限定账号、会话及时间范围的新增证据，不读取其他数据。引用必须使用链接。\n\nevidence\n\nTask text'
    const message = splitLegacyAttachments(user(stored), true)
    expect(message).toMatchObject({ content: '', context: stored })
    expect(modelContent(message)).toBe(stored)
  })
  it('keeps pasted lookalikes intact and stays fast on very long text', () => {
    const lookalikes = ['Example\n\nSelected context snapshot: arbitrary text', 'x\n\n（本次聚焦以下会话，请优先分析它们：' + 'a'.repeat(1_000_000) + '）']
    const started = performance.now()
    for (const text of lookalikes) expect(splitLegacyAttachments(user(text)).content).toBe(text)
    expect(performance.now() - started).toBeLessThan(500)
    const semicolon = splitLegacyAttachments(user('q\n\n（本次聚焦以下会话，请优先分析它们：A；B = wxid_a；C = wxid_c）'))
    expect(semicolon.references).toMatchObject([{ id: 'wxid_a', label: 'A；B' }, { id: 'wxid_c', label: 'C' }])
  })
  it('leaves ordinary messages alone and rejects malformed references', () => {
    for (const text of ['hello', '（本次聚焦以下会话，请优先分析它们：A = b）', 'a\n\nb']) expect(splitLegacyAttachments(user(text)).content).toBe(text)
    expect(normalizeReferences([{ id: 'a', label: 'x\n- y', kind: 'bad' }, { id: 'a' }, null, {}])).toEqual([{ id: 'a', label: 'x - y', kind: 'private' }])
    expect(normalizeReferences('x')).toEqual([])
    expect(referenceContext([])).toBe('')
  })
})
