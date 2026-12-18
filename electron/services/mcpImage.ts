/**
 * `get_message_image`：把一条图片消息的图片本身交给 MCP 客户端（Evernight WePort 插件 0.3 的
 * `view_image` 依赖它）。只返回一张已在本机的图片，不接受任何文件路径参数。
 *
 * 返回形状由 Evernight `Bridge.cs` 固定：成功时第一项是 `image`，第二项是 `{"success":true}`；
 * 失败时 `isError: true`，文本是 `{"success":false,"error":"…"}`，error 会原样显示给用户。
 */
import { z } from 'zod'

export const messageImageSchema = {
  sessionId: z.string().min(1).describe('Chat ID (username), e.g. wxid_xxx or xxx@chatroom'),
  localId: z.union([z.string().regex(/^\d+$/), z.number().int().positive()]).describe('localId (or localIdRaw) of an image message from get_messages'),
  createTime: z.number().int().positive().describe('createTime of the same message, Unix seconds'),
  maxEdge: z.number().int().min(256).max(2560).optional().describe('Longest edge of the returned picture in pixels, default 1600'),
}

export interface MessageImageRequest { sessionId: string; localId: string | number; createTime: number; maxEdge?: number }

export interface MessageImageDeps {
  /** Loads the message; must already apply lock filtering. */
  getMessage(identity: { sessionId: string; localId: string; ts: number }): Promise<{ success: boolean; message?: { localType?: number; imageMd5?: string; imageDatName?: string; createTime?: number }; error?: string }>
  getImageData(identity: { sessionId: string; localId: string; ts: number }): Promise<{ success: boolean; data?: string; error?: string }>
  /** Re-encodes base64 image data so its longest edge is at most `maxEdge`. */
  resize(base64: string, maxEdge: number): Promise<{ data: string; mimeType: string }>
}

type ToolResult = { content: Array<{ type: 'image'; data: string; mimeType: string } | { type: 'text'; text: string }>; isError?: boolean }

export function imageFailure(error: string): ToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ success: false, error }) }] }
}

export async function loadMessageImage(request: MessageImageRequest, deps: MessageImageDeps): Promise<ToolResult> {
  const identity = { sessionId: request.sessionId, localId: String(request.localId), ts: request.createTime }
  const found = await deps.getMessage(identity)
  if (!found.success || !found.message) return imageFailure('消息不存在或已不可读')
  const message = found.message
  // Scope is checked against the requested time. Reject stale or mismatched identities.
  if (Number(message.createTime) !== request.createTime) return imageFailure('消息不存在或已不可读')
  if (Number(message.localType) !== 3 && !message.imageMd5 && !message.imageDatName) return imageFailure('这条消息不是图片')
  const image = await deps.getImageData(identity)
  if (!image.success || !image.data) return imageFailure(image.error ? normalizeImageError(image.error) : '图片未下载')
  try {
    const picture = await deps.resize(image.data, request.maxEdge ?? 1600)
    if (!picture.data) return imageFailure('图片无法解码')
    return { content: [{ type: 'image', data: picture.data, mimeType: picture.mimeType }, { type: 'text', text: JSON.stringify({ success: true }) }] }
  } catch {
    return imageFailure('图片无法解码')
  }
}

/** Raw decrypt errors are long and technical; Evernight shows this text to the user. */
function normalizeImageError(error: string): string {
  if (/密钥|key/i.test(error)) return '图片密钥缺失或不匹配，请在 Weport 中重新获取图片密钥'
  if (/未找到|不存在|not found|ENOENT|md5|datName/i.test(error)) return '图片未下载'
  return '图片无法读取'
}
