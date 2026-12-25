import { EventEmitter } from 'events'
import { Readable } from 'stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const replies: Array<{ status?: number; body?: string; length?: number; error?: string; cut?: boolean }> = []
const hosts: string[] = []
vi.mock('https', () => ({
  request: (options: { hostname: string }, callback: (response: unknown) => void) => {
    hosts.push(options.hostname)
    const reply = replies.shift()!
    const request = Object.assign(new EventEmitter(), {
      setTimeout: () => request, destroy: () => undefined,
      end: () => queueMicrotask(() => {
        if (reply.error) return void request.emit('error', new Error(reply.error))
        const source = reply.cut
          ? new Readable({ read: () => undefined })
          : Readable.from(reply.body ? [Buffer.from(reply.body)] : [])
        const response = Object.assign(source, {
          statusCode: reply.status ?? 200, headers: { 'content-length': String(reply.length ?? reply.body?.length ?? 0) },
        })
        callback(response)
        if (reply.cut) { source.push(reply.body); setImmediate(() => source.destroy()) }
      }),
    })
    return request
  },
}))
import { downloadSnsMedia } from './snsDownload'

describe('downloadSnsMedia', () => {
  beforeEach(() => { replies.length = 0; hosts.length = 0 })
  it('retries dropped and truncated downloads', async () => {
    replies.push({ error: 'ECONNRESET' }, { body: 'abc', length: 9 }, { body: 'abcdef' })
    expect(await downloadSnsMedia('https://a/b', 0)).toMatchObject({ ok: true, data: Buffer.from('abcdef') })
  })
  it('settles when the connection closes halfway', async () => {
    replies.push({ body: 'abc', cut: true }, { body: 'abc', cut: true }, { body: 'abc', cut: true })
    expect((await downloadSnsMedia('https://a/b', 0)).ok).toBe(false)
  })
  it('does not retry a definite refusal', async () => {
    replies.push({ status: 404 })
    expect(await downloadSnsMedia('https://a/b', 0)).toEqual({ ok: false, status: 404, error: 'HTTP 404' })
    expect(hosts).toHaveLength(1)
  })
  it('requests covers from the host with a valid certificate', async () => {
    replies.push({ body: 'x' })
    await downloadSnsMedia('https://vweixinthumb.tc.qq.com/150/20250/snsvideodownload?a=1', 0)
    expect(hosts).toEqual(['shzjwxsns.video.qq.com'])
  })
})
