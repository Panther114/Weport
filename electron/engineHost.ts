/**
 * Process entry of the v2 data engine (docs/engine/specs/host-protocol.md).
 *
 * The main process starts this script with Electron's `utilityProcess.fork`
 * (electron/services/engineHostClient.ts): a separate process, so a crash or a
 * long query never stalls the UI, but no Chromium instance and no renamed
 * executable. Requests arrive on `process.parentPort` as `{ id, type, payload }`
 * and are answered with `{ id, result }` or `{ id, error }`; engine events are
 * sent as `{ id: -1, type, payload }`. `{ id: -2, type: 'shutdown' }` closes the
 * account and exits.
 *
 * Started with Node's `child_process.fork` (serialization 'advanced') instead,
 * the same protocol runs over the Node IPC channel; the replay harness uses
 * this to exercise the built script across a real process boundary.
 */
import { createEngine } from './engine/core/createEngine'
import { dispatch } from './engine/host/dispatch'

interface Request {
  id: number
  type: string
  payload?: Record<string, unknown>
}

interface ParentPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  postMessage(message: unknown): void
}

function nodeIpcPort(): ParentPort | undefined {
  if (typeof process.send !== 'function') return undefined
  return {
    on: (_event, listener) => { process.on('message', (data) => listener({ data })) },
    postMessage: (message) => { process.send!(message as object) },
  }
}

const port = (process as unknown as { parentPort?: ParentPort }).parentPort ?? nodeIpcPort()
if (!port) {
  throw new Error('engineHost must be started with utilityProcess.fork or child_process.fork')
}

const engine = createEngine()
engine.setEventSink((type, payload) => port.postMessage({ id: -1, type, payload }))

/** Requests run one at a time, in arrival order, like the legacy host. */
let queue: Promise<void> = Promise.resolve()

async function handle(request: Request): Promise<void> {
  if (request.type === 'shutdown') {
    await engine.shutdown().catch(() => {})
    if (request.id >= 0) port!.postMessage({ id: request.id, result: { success: true } })
    process.exit(0)
  }
  const response = await dispatch(engine, request.type, request.payload ?? {})
  port!.postMessage({ id: request.id, ...response })
}

port.on('message', ({ data }) => {
  const request = data as Request
  if (!request || typeof request.id !== 'number' || typeof request.type !== 'string') return
  queue = queue.then(() => handle(request)).catch((error) => {
    port.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) })
  })
})
