import { describe, expect, it, vi } from 'vitest'
import { loadMessageImage, type MessageImageDeps } from './mcpImage'

function deps(overrides: Partial<MessageImageDeps> = {}): MessageImageDeps {
  return {
    getMessage: vi.fn(async () => ({ success: true, message: { createTime: request.createTime, localType: 3, imageMd5: 'abc' } })),
    getImageData: vi.fn(async () => ({ success: true, data: 'AAAA' })),
    resize: vi.fn(async () => ({ data: 'JPEG', mimeType: 'image/jpeg' })),
    ...overrides,
  }
}
const request = { sessionId: 'room@chatroom', localId: '77', createTime: 1796520320 }

describe('get_message_image result shape (Evernight WePort plugin 0.3 contract)', () => {
  it('returns the picture first and {"success":true} second', async () => {
    const d = deps()
    const result = await loadMessageImage({ ...request, maxEdge: 800 }, d)
    expect(result.isError).toBeUndefined()
    expect(result.content).toEqual([{ type: 'image', data: 'JPEG', mimeType: 'image/jpeg' }, { type: 'text', text: '{"success":true}' }])
    expect(d.getMessage).toHaveBeenCalledWith({ sessionId: 'room@chatroom', localId: '77', ts: 1796520320 })
    expect(d.resize).toHaveBeenCalledWith('AAAA', 800)
  })
  it('rejects a mismatched timestamp before accessing media', async () => {
    const d = deps()
    const result = await loadMessageImage({ ...request, createTime: request.createTime + 1 }, d)
    expect(result.isError).toBe(true)
    expect(d.getImageData).not.toHaveBeenCalled()
  })
  it('defaults the longest edge to 1600', async () => {
    const d = deps()
    await loadMessageImage(request, d)
    expect(d.resize).toHaveBeenCalledWith('AAAA', 1600)
  })
  it.each([
    ['a missing message', { getMessage: async () => ({ success: false, error: 'x' }) }, '消息不存在或已不可读'],
    ['a text message', { getMessage: async () => ({ success: true, message: { createTime: request.createTime, localType: 1 } }) }, '这条消息不是图片'],
    ['a picture that is not on disk', { getImageData: async () => ({ success: false, error: '未找到图片文件' }) }, '图片未下载'],
    ['a missing image key', { getImageData: async () => ({ success: false, error: '图片密钥不正确' }) }, '图片密钥缺失或不匹配，请在 Weport 中重新获取图片密钥'],
    ['an undecodable picture', { resize: async () => { throw new Error('bad') } }, '图片无法解码'],
  ] as const)('reports %s as an MCP error with a readable reason', async (_label, override, error) => {
    const result = await loadMessageImage(request, deps(override as Partial<MessageImageDeps>))
    expect(result.isError).toBe(true)
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({ success: false, error })
  })
})
