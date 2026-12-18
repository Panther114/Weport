/**
 * macOS database key capture through the system `lldb` (v1.3.5, experimental).
 *
 * ## Why this exists
 *
 * From WeChat 4.1.10 the database key is no longer kept in memory as text, so the
 * memory-scanning helper finds nothing, and attaching to a running WeChat fails
 * anyway (`task_for_pid` is refused for a hardened, sandboxed app). WeChat still
 * derives every database key with the system function `CCKeyDerivationPBKDF`
 * (CommonCrypto) when the user logs in. That function belongs to macOS, so a
 * breakpoint on it does not depend on the WeChat build.
 *
 * Launching (not attaching to) WeChat under a debugger is allowed once the user
 * has turned off SIP's *debugging restriction* (`csrutil enable --without debug`
 * in Recovery mode). The other SIP protections stay on, and full SIP can be
 * restored after the key has been saved.
 *
 * ## Flow
 *
 * 1. Read page 1 (salt + HMAC) of the user's WeChat databases; without them no
 *    capture is accepted (they are the only proof that a password is the key).
 * 2. Quit WeChat, then start it under `lldb --batch` with a Python breakpoint
 *    callback on `CCKeyDerivationPBKDF`.
 * 3. On each call whose salt matches one of those databases, the callback checks
 *    the password with the SQLCipher page-1 HMAC. Only a verified password stops
 *    the process; the batch script then detaches, so WeChat keeps running.
 * 4. Node checks the result again with `verifyHexKeyForPage` (the same rule the
 *    key-health panel uses) before returning it.
 *
 * Key material is printed only on lldb's stdout pipe to this process and is never
 * logged. The temporary folder (script, encrypted page copies) is always removed.
 *
 * No code from other projects is reused here; the method (a CommonCrypto PBKDF
 * breakpoint) is public knowledge.
 */
import { execFile, spawn } from 'child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import { listDbFiles, readPage1, SALT_BYTES, verifyHexKeyForPage } from './wcdbPageKey'

const execFileAsync = promisify(execFile)

export interface CsrutilStatus {
  /** `enabled` / `disabled`, or `custom` for a partial configuration. */
  sip: 'enabled' | 'disabled' | 'custom' | 'unknown'
  /** True when a debugger may launch a hardened app (SIP off, or the debugging restriction off). */
  debuggingAllowed: boolean
}

/** Parses `csrutil status`. A custom configuration lists each protection on its own line. */
export function parseCsrutilStatus(stdout: string): CsrutilStatus {
  const text = String(stdout || '')
  const head = /System Integrity Protection status:\s*([a-z]+)/i.exec(text)?.[1]?.toLowerCase()
  const debugLine = /Debugging Restrictions:\s*([a-z]+)/i.exec(text)?.[1]?.toLowerCase()
  const custom = /custom configuration/i.test(text) || Boolean(debugLine)
  const sip: CsrutilStatus['sip'] = head === 'disabled' ? 'disabled' : custom ? 'custom' : head === 'enabled' ? 'enabled' : 'unknown'
  return { sip, debuggingAllowed: sip === 'disabled' || debugLine === 'disabled' }
}

export async function readCsrutilStatus(): Promise<CsrutilStatus & { error?: string }> {
  try {
    const { stdout } = await execFileAsync('/usr/bin/csrutil', ['status'], { timeout: 10_000 })
    return parseCsrutilStatus(stdout)
  } catch (e: any) {
    return { sip: 'unknown', debuggingAllowed: false, error: String(e?.message || e) }
  }
}

export interface PageTarget {
  salt: Buffer
  page1: Buffer
  /** Database path, for diagnostics only. */
  path: string
}

const XWECHAT_ROOTS = (): string[] => {
  const home = homedir()
  return [
    join(home, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Documents', 'xwechat_files'),
    join(home, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Documents', 'xwechat'),
    join(home, 'Documents', 'xwechat_files'),
    join(home, 'Documents', 'xwechat'),
  ]
}

/** One readable database page per account (session/contact/message first). */
export function collectPageTargets(roots: string[] = XWECHAT_ROOTS(), perAccount = 2): PageTarget[] {
  const out: PageTarget[] = []
  const rank = (kind: string) => (kind === 'session' ? 0 : kind === 'contact' ? 1 : kind.startsWith('message_') ? 2 : 3)
  for (const root of roots) {
    let accounts: string[] = []
    try { accounts = readdirSync(root) } catch { continue }
    for (const name of accounts) {
      const storage = join(root, name, 'db_storage')
      try { if (!statSync(storage).isDirectory()) continue } catch { continue }
      let files: ReturnType<typeof listDbFiles> = []
      try { files = listDbFiles(storage, { maxFiles: 60, allowTruncated: true }) } catch { continue }
      let taken = 0
      for (const file of [...files].sort((a, b) => rank(a.kind) - rank(b.kind))) {
        if (taken >= perAccount) break
        const read = readPage1(file.path)
        if (!read.ok || !read.page1) continue
        out.push({ salt: read.page1.subarray(0, SALT_BYTES), page1: read.page1, path: file.path })
        taken += 1
      }
    }
  }
  return out
}

/**
 * Python breakpoint callback. It reads the PBKDF arguments (arm64: x0..x7,
 * x86_64: rdi, rsi, rdx, rcx, r8, r9), filters by salt, and verifies the password
 * against the matching page with the SQLCipher 4 page-1 HMAC.
 */
export const LLDB_CAPTURE_SCRIPT = String.raw`import lldb, os, json, hashlib, hmac

_DIR = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(_DIR, 'targets.json')) as _f:
    _TARGETS = [(bytes.fromhex(t['salt']), bytes.fromhex(t['page'])) for t in json.load(_f)]
_CALLS = [0]


def _reg(frame, *names):
    for name in names:
        reg = frame.FindRegister(name)
        if reg.IsValid():
            return reg.GetValueAsUnsigned()
    return 0


def _rounds(frame, proc):
    reg = frame.FindRegister('x6')
    if reg.IsValid():
        return reg.GetValueAsUnsigned() & 0xffffffff
    err = lldb.SBError()
    value = proc.ReadUnsignedFromMemory(_reg(frame, 'rsp') + 8, 4, err)
    return value if err.Success() else 0


def _page_matches(password, salt, page, rounds):
    enc = hashlib.pbkdf2_hmac('sha512', password, salt, rounds, 32)
    mac_key = hashlib.pbkdf2_hmac('sha512', enc, bytes(b ^ 0x3a for b in salt), 2, 32)
    digest = hmac.new(mac_key, page[16:4032] + (1).to_bytes(4, 'little'), hashlib.sha512).digest()
    return hmac.compare_digest(digest, page[4032:4096])


def on_pbkdf(frame, bp_loc, internal_dict):
    proc = frame.GetThread().GetProcess()
    pw_addr, pw_len = _reg(frame, 'x1', 'rsi'), _reg(frame, 'x2', 'rdx')
    salt_addr, salt_len = _reg(frame, 'x3', 'rcx'), _reg(frame, 'x4', 'r8')
    rounds = _rounds(frame, proc)
    _CALLS[0] += 1
    print('WEPORT_CALL n=%d pw=%d salt=%d rounds=%d' % (_CALLS[0], pw_len, salt_len, rounds), flush=True)
    if salt_len != 16 or not (8 <= pw_len <= 256) or not (1 <= rounds <= 1000000):
        return False
    err = lldb.SBError()
    salt = proc.ReadMemory(salt_addr, 16, err)
    if not err.Success():
        return False
    pages = [page for (s, page) in _TARGETS if s == bytes(salt)]
    if not pages:
        return False
    password = proc.ReadMemory(pw_addr, pw_len, err)
    if not err.Success():
        return False
    password = bytes(password)
    if _page_matches(password, bytes(salt), pages[0], rounds):
        print('WEPORT_KEY=' + password.hex() + ' rounds=%d' % rounds, flush=True)
        return True
    print('WEPORT_MISMATCH n=%d' % _CALLS[0], flush=True)
    return False
`

/** lldb batch commands: load the callback, break on the PBKDF, run, then detach once it stops. */
export function buildLldbCommands(scriptPath: string, wechatBinary: string): string {
  const q = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  return [
    'settings set auto-confirm true',
    `command script import ${q(scriptPath)}`,
    `target create ${q(wechatBinary)}`,
    'breakpoint set --name CCKeyDerivationPBKDF',
    'breakpoint command add --python-function weport_capture.on_pbkdf 1',
    'process launch --no-stdio',
    'process detach',
    'quit',
    '',
  ].join('\n')
}

/**
 * Turns the captured PBKDF password into the 64-hex key Weport stores.
 * 32 raw bytes → their hex; a 64-character ASCII hex string → that string.
 */
export function keyHexFromPassword(passwordHex: string): string | null {
  const bytes = Buffer.from(String(passwordHex || ''), 'hex')
  if (bytes.length === 32) return bytes.toString('hex')
  const text = bytes.toString('latin1')
  if (bytes.length === 64 && /^[0-9a-fA-F]{64}$/.test(text)) return text.toLowerCase()
  return null
}

/** Extracts the verified password from lldb output; `null` until the callback has printed one. */
export function parseCaptureOutput(stdout: string): { passwordHex: string; rounds: number } | null {
  const match = /WEPORT_KEY=([0-9a-f]+) rounds=(\d+)/.exec(String(stdout || ''))
  return match ? { passwordHex: match[1], rounds: Number(match[2]) } : null
}

export type LldbCaptureCode =
  | 'NO_DATABASE' | 'NO_WECHAT' | 'NO_LLDB' | 'WECHAT_STILL_RUNNING' | 'TIMEOUT' | 'NOT_VERIFIED' | 'LLDB_FAILED' | 'UNSUPPORTED_KEY'

export interface LldbCaptureResult {
  success: boolean
  key?: string
  code?: LldbCaptureCode
  error?: string
  /** Redacted step log (no key material) for the diagnostics package. */
  steps: string[]
}

const CAPTURE_MESSAGES: Record<LldbCaptureCode, string> = {
  NO_DATABASE: '读不到微信的数据库文件。请先在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」中允许 Weport，然后重试。',
  NO_WECHAT: '没有找到微信。请确认微信安装在「应用程序」文件夹中。',
  NO_LLDB: '需要 Xcode 命令行工具。请在「终端」中运行 xcode-select --install，安装完成后重试。',
  WECHAT_STILL_RUNNING: '微信没有退出。请手动退出微信（Command-Q），然后重试。',
  TIMEOUT: '在等待时间内没有完成登录。请重试，并在微信重新打开后完成登录。',
  NOT_VERIFIED: '捕获到了数据，但它无法打开这台电脑上的微信数据库，因此没有使用。',
  LLDB_FAILED: '调试器没有成功启动微信。请确认「调试限制」已关闭，并在系统询问时允许调试。',
  UNSUPPORTED_KEY: '捕获到了密钥，但格式不受支持。请导出诊断信息并反馈。',
}

export function captureMessage(code: LldbCaptureCode): string {
  return CAPTURE_MESSAGES[code]
}

async function findLldb(): Promise<string | null> {
  try {
    await execFileAsync('/usr/bin/xcode-select', ['-p'], { timeout: 10_000 })
    const { stdout } = await execFileAsync('/usr/bin/xcrun', ['--find', 'lldb'], { timeout: 20_000 })
    const path = stdout.trim()
    return path && existsSync(path) ? path : null
  } catch {
    return null
  }
}

function findWeChatBinary(): string | null {
  for (const base of ['/Applications', join(homedir(), 'Applications')]) {
    const binary = join(base, 'WeChat.app', 'Contents', 'MacOS', 'WeChat')
    if (existsSync(binary)) return binary
  }
  return null
}

async function weChatRunning(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('/usr/bin/pgrep', ['-x', 'WeChat'], { timeout: 5_000 })
    return stdout.trim().length > 0
  } catch {
    return false
  }
}

async function quitWeChat(): Promise<boolean> {
  if (!(await weChatRunning())) return true
  try {
    await execFileAsync('/usr/bin/osascript', ['-e', 'tell application id "com.tencent.xinWeChat" to quit'], { timeout: 15_000 })
  } catch { /* fall through to the wait */ }
  for (let i = 0; i < 20; i += 1) {
    if (!(await weChatRunning())) return true
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

export async function captureDbKeyWithLldb(options: {
  timeoutMs?: number
  onStatus?: (message: string, level: number) => void
} = {}): Promise<LldbCaptureResult> {
  const steps: string[] = []
  const fail = (code: LldbCaptureCode): LldbCaptureResult => {
    steps.push(`failed: ${code}`)
    return { success: false, code, error: CAPTURE_MESSAGES[code], steps }
  }
  const status = options.onStatus

  const targets = collectPageTargets()
  steps.push(`database pages: ${targets.length}`)
  if (targets.length === 0) return fail('NO_DATABASE')

  const binary = findWeChatBinary()
  steps.push(`wechat: ${binary ? 'found' : 'missing'}`)
  if (!binary) return fail('NO_WECHAT')

  const lldbPath = await findLldb()
  steps.push(`lldb: ${lldbPath ? 'found' : 'missing'}`)
  if (!lldbPath) return fail('NO_LLDB')

  status?.('正在退出微信，稍后会由 Weport 重新打开…', 0)
  if (!(await quitWeChat())) return fail('WECHAT_STILL_RUNNING')

  const dir = mkdtempSync(join(tmpdir(), 'weport-lldb-'))
  try {
    const scriptPath = join(dir, 'weport_capture.py')
    writeFileSync(scriptPath, LLDB_CAPTURE_SCRIPT, { mode: 0o600 })
    writeFileSync(join(dir, 'targets.json'), JSON.stringify(targets.map((t) => ({ salt: t.salt.toString('hex'), page: t.page1.toString('hex') }))), { mode: 0o600 })
    const commandsPath = join(dir, 'commands.lldb')
    writeFileSync(commandsPath, buildLldbCommands(scriptPath, binary), { mode: 0o600 })

    status?.('微信已重新打开。请在微信中登录，密钥会在登录时取得…', 0)
    const output = await new Promise<{ stdout: string; timedOut: boolean; exitCode: number | null }>((resolve) => {
      const child = spawn(lldbPath, ['--batch', '--no-lldbinit', '--source', commandsPath], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let settled = false
      const finish = (timedOut: boolean, exitCode: number | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ stdout, timedOut, exitCode })
      }
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM') } catch { /* already gone */ }
        finish(true, null)
      }, Math.max(30_000, options.timeoutMs ?? 180_000))
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
        if (stdout.length > 1_000_000) stdout = stdout.slice(-200_000)
      })
      child.stderr.on('data', () => { /* lldb chatter; never logged (may echo memory) */ })
      child.on('error', () => finish(false, -1))
      child.on('close', (code) => finish(false, code))
    })

    const calls = (output.stdout.match(/WEPORT_CALL /g) || []).length
    const mismatches = (output.stdout.match(/WEPORT_MISMATCH/g) || []).length
    steps.push(`pbkdf calls: ${calls}, salt matches rejected: ${mismatches}, exit: ${output.exitCode}`)
    const captured = parseCaptureOutput(output.stdout)
    if (!captured) {
      if (output.timedOut) return fail('TIMEOUT')
      return fail(calls > 0 ? 'NOT_VERIFIED' : 'LLDB_FAILED')
    }
    steps.push(`captured rounds: ${captured.rounds}`)
    const key = keyHexFromPassword(captured.passwordHex)
    if (!key) return fail('UNSUPPORTED_KEY')
    // Same acceptance rule as KeyHealth: the key must open page 1 of a real database.
    if (!targets.some((target) => verifyHexKeyForPage(target.page1, key))) return fail('NOT_VERIFIED')
    steps.push('verified against database page 1')
    return { success: true, key, steps }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* temp cleanup is best effort */ }
  }
}
