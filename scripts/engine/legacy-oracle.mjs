// Drives the pre-rewrite (legacy) WCDB host as a reference oracle.
//
// The legacy native wrapper only initialises inside an executable named
// WeFlow.exe, so the oracle hardlinks one next to the development Electron
// binary and runs the baseline build's dist-electron/wcdbHost.js in pure Node
// mode over the Node IPC channel ({ id, type, payload } -> { id, result|error }).
//
// The baseline build lives in .cache/oracle-src (a detached worktree of the
// `pre-mit-baseline` tag, built with `npx vite build`); see docs/engine/oracle.md.
// This file is only used for differential testing and is removed with the
// legacy engine at cutover.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
export const ORACLE_SRC = path.join(ROOT, '.cache', 'oracle-src')

function hostExecutable() {
  const dist = path.join(ROOT, 'node_modules', 'electron', 'dist')
  if (process.platform !== 'win32') throw new Error('The legacy oracle is supported on Windows only.')
  const target = path.join(dist, 'WeFlow.exe')
  if (!fs.existsSync(target)) fs.linkSync(path.join(dist, 'electron.exe'), target)
  return target
}

export class LegacyOracle {
  constructor({ timeoutMs = 180_000 } = {}) {
    this.timeoutMs = timeoutMs
    this.nextId = 1
    this.pending = new Map()
    this.child = null
    /** Receives `{ id: -1, type, payload }` events, for example `monitor`. */
    this.onEvent = null
  }

  start() {
    const hostScript = path.join(ORACLE_SRC, 'dist-electron', 'wcdbHost.js')
    if (!fs.existsSync(hostScript)) throw new Error(`Baseline host build missing: ${hostScript}`)
    this.child = spawn(hostExecutable(), [hostScript], {
      cwd: ORACLE_SRC,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', WEFLOW_WORKER: '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
    })
    this.stderr = ''
    this.child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-4000) })
    this.child.on('message', (msg) => {
      // Unsolicited host events (id -1), such as database monitor notifications.
      if (msg && msg.id === -1) { this.onEvent?.(msg); return }
      if (!msg || typeof msg.id !== 'number' || msg.id < 0) return
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(msg.error))
      else entry.resolve(msg.result)
    })
    this.child.on('exit', (code) => {
      for (const entry of this.pending.values()) entry.reject(new Error(`Legacy host exited with ${code}`))
      this.pending.clear()
    })
    return this.call('setPaths', {
      resourcesPath: path.join(ORACLE_SRC, 'resources'),
      userDataPath: path.join(ROOT, '.cache', 'oracle-userdata'),
    })
  }

  call(type, payload = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Legacy host call ${type} timed out`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.child.send({ id, type, payload })
    })
  }

  async stop() {
    if (!this.child || this.child.exitCode !== null) return
    try { await this.call('shutdown') } catch { /* already gone */ }
    this.child.kill()
  }
}
