import { fork } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { isMainThread } from 'node:worker_threads'

/**
 * The interface wcdbService uses to talk to a database host: messages
 * `{ id, type, payload }` out, `{ id, result | error }` and `{ id: -1, type, payload }`
 * events back, plus `error` and `exit` events.
 */
export interface HostClient extends EventEmitter {
  postMessage(message: unknown): boolean
  killNow(): void
  terminate(): Promise<void>
}

/** Which engine serves database requests: see `engineMode()`. */
export type EngineMode = 'legacy' | 'v2' | 'shadow'

/**
 * `WEPORT_ENGINE` selects the engine: `legacy` (the WCDB host), `v2` (the
 * engine in electron/engine) or `shadow` (legacy answers, v2 runs the same
 * read requests alongside and differences are logged by request type).
 */
export function engineMode(): EngineMode {
  const value = String(process.env.WEPORT_ENGINE || '').trim().toLowerCase()
  return value === 'v2' || value === 'shadow' ? value : 'legacy'
}

/** The engine process as both spawn routes expose it. */
interface EngineChild {
  postMessage(message: unknown): void
  kill(): boolean
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  once(event: 'exit', listener: (code: number) => void): unknown
  stderr?: NodeJS.ReadableStream | null
}

/** Electron's utilityProcess, available in the main thread of the main process only. */
function utilityProcessApi(): typeof import('electron').utilityProcess | null {
  if (!isMainThread) return null
  try {
    // Loaded lazily so tests and plain-Node tools can import this module.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const api = (require('electron') as typeof import('electron')).utilityProcess
    return typeof api?.fork === 'function' ? api : null
  } catch {
    return null
  }
}

/**
 * Fallback for worker threads (the report workers): the app executable in Node
 * mode, speaking the same protocol over the Node IPC channel with structured
 * clone, which electron/engineHost.ts accepts as well.
 */
function forkNodeMode(script: string): EngineChild {
  const child = fork(script, [], {
    execPath: process.execPath,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  return {
    postMessage: (message) => { child.send(message as object) },
    kill: () => child.kill(),
    on: (event: 'message' | 'exit', listener: (value: any) => void) => child.on(event, listener),
    once: (event: 'exit', listener: (code: number) => void) => child.once(event, (code) => listener(code ?? 0)),
    stderr: child.stderr,
  } as EngineChild
}

/** Script of the v2 engine process, next to the main bundle in dist-electron. */
function engineHostScript(): string {
  return join(__dirname, 'engineHost.js')
}

/**
 * Runs the v2 engine (electron/engineHost.ts) in an Electron utility process,
 * or, from a worker thread, as a Node-mode child of the app executable. Either
 * way it is the app's own executable under its own name, so no renamed copy and
 * no second Chromium instance is involved.
 */
export class EngineHostClient extends EventEmitter implements HostClient {
  private child: EngineChild | null = null

  constructor() {
    super()
    try {
      this.spawn()
    } catch (error) {
      process.nextTick(() => this.emit('error', error))
    }
  }

  private spawn(): void {
    const script = engineHostScript()
    const utility = utilityProcessApi()
    const child = utility
      ? utility.fork(script, [], { serviceName: 'Weport Data Engine', stdio: ['ignore', 'ignore', 'pipe'] }) as unknown as EngineChild
      : forkNodeMode(script)
    console.log(`[engine-host] script=${script} mode=${utility ? 'utility' : 'node'} platform=${process.platform}`)
    this.child = child
    child.on('message', (message) => this.emit('message', message))
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim()
      if (text) console.error('[engine-host]', text)
    })
    child.on('exit', (code) => {
      if (this.child === child) this.child = null
      this.emit('exit', code)
    })
  }

  postMessage(message: unknown): boolean {
    if (!this.child) {
      this.emit('error', new Error('数据引擎进程不可用'))
      return false
    }
    try {
      this.child.postMessage(message)
      return true
    } catch (error) {
      this.emit('error', error instanceof Error ? error : new Error(String(error)))
      return false
    }
  }

  killNow(): void {
    const child = this.child
    this.child = null
    try { child?.kill() } catch { /* already gone */ }
  }

  async terminate(): Promise<void> {
    const child = this.child
    if (!child) return
    try { child.postMessage({ id: -2, type: 'shutdown', payload: {} }) } catch { /* already gone */ }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* already gone */ }
        resolve()
      }, 2000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    if (this.child === child) this.child = null
  }
}

/**
 * Request types the shadow engine also runs. Writes, cursors (their ids are
 * host-specific), file exports, free SQL and Windows Hello are never mirrored,
 * so shadow mode cannot change data or show a second prompt.
 */
const SHADOW_SKIP = new Set([
  'setMonitor', 'markAllSessionsRead', 'execQuery', 'verifyUser',
  'openMessageCursor', 'fetchMessageBatch', 'closeMessageCursor',
  'exportTableSnapshot', 'importTableSnapshot', 'importTableSnapshotWithSchema',
  'installMessageAntiRevokeTriggers', 'uninstallMessageAntiRevokeTriggers',
  'installSnsBlockDeleteTrigger', 'uninstallSnsBlockDeleteTrigger',
  'deleteSnsPost', 'updateMessage', 'deleteMessage', 'getLogs',
])

/** JSON text with object keys sorted, for order-insensitive comparison of results. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  })
}

/** Per request type: requests compared, results that differed, and total time of each engine. */
export interface ShadowTally {
  compared: number
  differed: number
  legacyMs: number
  v2Ms: number
}

/**
 * Shadow mode: the legacy host answers every request; read requests are also
 * sent to the v2 engine and both results are compared. Only request types,
 * counts and timings are logged, never request or result content.
 */
export class ShadowHostClient extends EventEmitter implements HostClient {
  readonly tally = new Map<string, ShadowTally>()
  private readonly sent = new Map<number, { type: string; startedAt: number; legacy?: { json: string; ms: number }; v2?: { json: string; ms: number } }>()
  private shadowId = 1_000_000_000

  constructor(private readonly primary: HostClient, private readonly shadow: HostClient) {
    super()
    primary.on('message', (message: any) => {
      this.record(message?.id, 'legacy', message)
      this.emit('message', message)
    })
    primary.on('error', (error) => this.emit('error', error))
    primary.on('exit', (code) => this.emit('exit', code))
    shadow.on('message', (message: any) => this.record(message?.id, 'v2', message))
    shadow.on('error', (error) => console.warn('[engine-shadow] v2 engine error:', error instanceof Error ? error.message : String(error)))
  }

  postMessage(message: any): boolean {
    const ok = this.primary.postMessage(message)
    const type = String(message?.type || '')
    if (ok && typeof message?.id === 'number' && message.id >= 0 && !SHADOW_SKIP.has(type)) {
      const startedAt = Date.now()
      this.sent.set(message.id, { type, startedAt })
      this.shadow.postMessage({ ...message, id: this.shadowId + message.id })
    }
    return ok
  }

  private record(id: unknown, side: 'legacy' | 'v2', message: { result?: unknown; error?: string }): void {
    if (typeof id !== 'number' || id < 0) return
    const key = side === 'v2' ? id - this.shadowId : id
    const entry = this.sent.get(key)
    if (!entry) return
    entry[side] = { json: canonicalJson('error' in message && message.error !== undefined ? { error: true } : message.result), ms: Date.now() - entry.startedAt }
    if (!entry.legacy || !entry.v2) return
    this.sent.delete(key)
    const tally = this.tally.get(entry.type) ?? { compared: 0, differed: 0, legacyMs: 0, v2Ms: 0 }
    tally.compared += 1
    tally.legacyMs += entry.legacy.ms
    tally.v2Ms += entry.v2.ms
    if (entry.legacy.json !== entry.v2.json) {
      tally.differed += 1
      console.warn(`[engine-shadow] ${entry.type} differs (${tally.differed}/${tally.compared}); legacy ${entry.legacy.ms} ms, v2 ${entry.v2.ms} ms`)
    }
    this.tally.set(entry.type, tally)
    this.comparisons += 1
    if (this.comparisons % 25 === 0) this.logSummary()
  }

  private comparisons = 0

  /** One line: requests compared, how many differed, and both engines' total time. */
  logSummary(): void {
    let compared = 0, differed = 0, legacyMs = 0, v2Ms = 0
    for (const tally of this.tally.values()) {
      compared += tally.compared; differed += tally.differed; legacyMs += tally.legacyMs; v2Ms += tally.v2Ms
    }
    console.log(`[engine-shadow] summary: ${compared} requests of ${this.tally.size} types compared, ${differed} differed; legacy ${legacyMs} ms, v2 ${v2Ms} ms`)
  }

  killNow(): void {
    this.shadow.killNow()
    this.primary.killNow()
  }

  async terminate(): Promise<void> {
    this.logSummary()
    await Promise.all([this.shadow.terminate(), this.primary.terminate()])
  }
}
