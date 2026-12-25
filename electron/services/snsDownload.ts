/** 朋友圈 CDN 下载：完整性检查与瞬时故障重试。 */
import * as https from 'https'
import { pipeline, type Readable } from 'stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'zlib'
import { snsDownloadUrl } from '../../src/utils/snsMediaUrl'

export type SnsDownload =
  | { ok: true; data: Buffer; contentType: string; encrypted: boolean }
  | { ok: false; status?: number; error: string }

const IDLE_TIMEOUT_MS = 30_000

function requestOnce(url: string): Promise<SnsDownload> {
  return new Promise((resolve) => {
    try {
      const target = new URL(snsDownloadUrl(url))
      const request = https.request({
        hostname: target.hostname,
        path: target.pathname + target.search,
        method: 'GET',
        headers: {
          'User-Agent': 'MicroMessenger Client',
          'Accept': '*/*',
          'Accept-Encoding': 'gzip, deflate, br',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          'Connection': 'keep-alive',
        },
      }, (response) => {
        const status = Number(response.statusCode)
        if (status !== 200 && status !== 206) {
          response.resume()
          resolve({ ok: false, status, error: `HTTP ${status}` })
          return
        }
        const chunks: Buffer[] = []
        const encoding = response.headers['content-encoding']
        const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'deflate' ? createInflate() : encoding === 'br' ? createBrotliDecompress() : null
        const body: Readable = decoder ? pipeline(response, decoder, () => { /* 错误由 body 的 error 事件统一处理 */ }) : response
        body.on('data', (chunk: Buffer) => chunks.push(chunk))
        body.on('error', (error: Error) => resolve({ ok: false, error: error.message }))
        // 连接中途断开时流会关闭而没有 end；不处理会永远占住下载名额。
        body.on('close', () => resolve({ ok: false, error: '连接中断' }))
        body.on('end', () => {
          const data = Buffer.concat(chunks)
          const expected = Number(response.headers['content-length'])
          if (!data.length || (!decoder && Number.isFinite(expected) && expected > 0 && data.length !== expected)) {
            resolve({ ok: false, error: '下载不完整' })
            return
          }
          resolve({ ok: true, data, contentType: String(response.headers['content-type'] || ''), encrypted: String(response.headers['x-enc'] || '').trim() === '1' })
        })
      })
      request.on('error', (error: Error) => resolve({ ok: false, error: error.message }))
      request.setTimeout(IDLE_TIMEOUT_MS, () => {
        resolve({ ok: false, error: '请求超时' })
        request.destroy()
      })
      request.end()
    } catch (error) {
      resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  })
}

/** 明确的 4xx 不会因重试改变；断线、截断与 5xx 最多再试两次。 */
export async function downloadSnsMedia(url: string, retryDelayMs = 400): Promise<SnsDownload> {
  let result = await requestOnce(url)
  for (let attempt = 1; attempt < 3 && !result.ok && !(result.status && result.status < 500); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt))
    result = await requestOnce(url)
  }
  return result
}
