import { createHash, randomUUID } from 'crypto'
import { open } from 'fs/promises'
import { privacyLocks } from './privacyLockService'
import { classifyKind } from './searchIndexService'

export function iso(value: unknown, seconds = false): string | null {
  const ms = Number(value) * (seconds ? 1000 : 1)
  return Number.isFinite(ms) && ms > 0 && ms <= 8640000000000000 ? new Date(ms).toISOString() : null
}

type MessageFields = {
  localType?: number; createTime?: number; ts?: number; kind?: string; fileName?: string
  rawContent?: string; parsedContent?: string; documentText?: string; imageCaption?: string
  fileMd5?:string; fileSize?:number; attachmentText?:string
}

// Use only the application's existing account-local attachment resolver. Never
// accept a client path or fall back to a file with a matching name alone.
export async function attachText(rows:MessageFields[], resolve:(row:MessageFields)=>Promise<string | undefined>) {
  let remaining = 262144
  let attempts = 0
  for (const row of rows) {
    if (!row.fileName || !/\.(txt|md|csv|tsv|log|json)$/i.test(row.fileName) ||
        !row.fileMd5 || !/^[a-f0-9]{32}$/i.test(row.fileMd5) || (row.fileSize || 0) > remaining) continue
    if (!remaining || attempts++ >= 8) break
    try {
      const path = await resolve(row)
      if (!path) continue
      const file = await open(path,'r')
      try {
        const stat = await file.stat()
        if (!stat.isFile() || stat.size > remaining || !stat.size) continue
        const bytes = Buffer.alloc(stat.size)
        const read = await file.read(bytes,0,stat.size,0)
        if (read.bytesRead !== stat.size || bytes.includes(0) ||
            createHash('md5').update(bytes).digest('hex') !== row.fileMd5.toLowerCase()) continue
        row.attachmentText = new TextDecoder('utf-8',{fatal:true}).decode(bytes)
        remaining -= bytes.length
      } finally { await file.close() }
    } catch { /* Missing, invalid and offline files leave the original row intact. */ }
  }
}

export function describeMessage<T extends MessageFields>(row: T) {
  const type = Number(row.localType)
  const extra: Record<number,string> = { 42:'contact', 48:'location', 50:'call' }
  const typeName = row.fileName ? 'file' : extra[type] || row.kind ||
    (Number.isFinite(type) ? classifyKind(type,row.rawContent) : 'unknown')
  const caption = row.imageCaption || (typeName === 'image' ?
    /<(?:caption|imgdesc|description)>(?:<!\[CDATA\[)?([^<]*?)(?:\]\]>)?<\/(?:caption|imgdesc|description)>/i.exec(row.rawContent || '')?.[1]?.trim() : undefined)
  return { ...row, typeName, timestamp: iso(row.ts) || iso(row.createTime, true),
    ...(row.ts != null ? { tsIso:iso(row.ts) } : {}),
    ...(row.createTime != null ? { createTimeIso:iso(row.createTime,true) } : {}),
    ...(row.documentText ? { attachmentText:row.documentText } : {}),
    ...(caption ? { caption } : {}) }
}

// Native offsets count consumed source rows, including filtered records.
export function messagePage<T extends MessageFields>(result: {
  success:boolean; messages?:T[]; hasMore?:boolean; nextOffset?:number; error?:string
}, offset:number) {
  const next = result.nextOffset
  if (result.success && result.hasMore && (!Number.isSafeInteger(next) || next! <= offset)) {
    return { success:false, error:'Missing or invalid source continuation', nextOffset:null }
  }
  return { ...result, messages:result.messages?.map(describeMessage),
    nextOffset:result.success && result.hasMore ? next : null }
}

// A cursor pins one ordered snapshot to this MCP transport. The client never
// supplies sort keys or account IDs. New activity is visible on a fresh walk.
export class SessionPages {
  private pages = new Map<string,{ owner:string; rows:object[]; offset:number; size:number; expires:number }>()

  start(owner:string, rows:object[], limit?:number) {
    return this.take({ owner, rows, offset:0, size:limit || rows.length, expires:Date.now()+300000 })
  }
  next(owner:string, cursor:string, limit?:number) {
    const state = this.pages.get(cursor)
    this.pages.delete(cursor)
    if (!state || state.owner !== owner || Date.now() >= state.expires) {
      return {success:false, error:'Invalid or expired cursor. Restart list_sessions.', nextCursor:null}
    }
    return this.take({...state, size:limit || state.size})
  }
  private take(state:{ owner:string; rows:object[]; offset:number; size:number; expires:number }) {
    const locks = privacyLocks()
    const sessions: object[] = []
    let offset = state.offset
    while (offset < state.rows.length && sessions.length < state.size) {
      const row = state.rows[offset++] as { username?: string }
      if (row.username && locks.isSessionLocked(row.username)) continue
      sessions.push(row.username ? locks.withoutLockedPreview(row) : row)
    }
    const nextCursor = offset < state.rows.length ? randomUUID() : null
    if (nextCursor) {
      for (const [key,page] of this.pages) if (page.expires <= Date.now()) this.pages.delete(key)
      if (this.pages.size >= 8) this.pages.delete(this.pages.keys().next().value!)
      this.pages.set(nextCursor,{...state,offset})
    }
    return {success:true, count:sessions.length, sessions, nextCursor, hasMore:!!nextCursor}
  }
}

export function activityOrder(a:{username:string;lastTimestamp?:number},b:{username:string;lastTimestamp?:number}) {
  return (b.lastTimestamp || 0) - (a.lastTimestamp || 0) || (a.username < b.username ? -1 : a.username > b.username ? 1 : 0)
}
