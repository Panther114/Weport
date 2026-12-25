import { createReadStream, statSync } from 'fs'
import { extname } from 'path'
import { Readable } from 'stream'

const TYPES: Record<string, string> = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
}

/**
 * 音视频的分段读取。`net.fetch(file://…)` 忽略 Range 并总是返回整个文件，
 * 播放器因此无法拖动进度，长视频也要整段读完。返回 null 表示按普通文件处理。
 */
export function localMediaRange(header: string | null, path: string): Response | null {
  const type = TYPES[extname(path).toLowerCase()]
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim())
  if (!type || !match || (!match[1] && !match[2])) return null
  const { size } = statSync(path)
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
  const stream = createReadStream(path, { start, end })
  return new Response(Readable.toWeb(stream) as ReadableStream, {
    status: 206,
    headers: {
      'Content-Type': type,
      'Content-Length': String(end - start + 1),
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Accept-Ranges': 'bytes',
    },
  })
}
