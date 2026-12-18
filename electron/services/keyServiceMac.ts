import { app, shell } from 'electron'
import { join, basename, dirname } from 'path'
import { existsSync, readdirSync, readFileSync, statSync, chmodSync } from 'fs'
import { execFile, spawn } from 'child_process'
import { promisify } from 'util'
import crypto from 'crypto'
import { homedir } from 'os'
import { redactSecretsInText } from './diagnosticsRedaction'
import { captureDbKeyWithLldb, readCsrutilStatus } from './macLldbCapture'

type DbKeyResult = { success: boolean; key?: string; error?: string; logs?: string[] }
type ImageKeyResult = { success: boolean; xorKey?: number; aesKey?: string; verified?: boolean; error?: string }
const execFileAsync = promisify(execFile)

/**
 * v1.3.5：macOS 自动获取密钥的真实前提。旧文案说"关闭 SIP 也不保证成功、不建议"，
 * 等于告诉用户无路可走。实际可行的做法是只关闭 SIP 的「调试限制」一次，取得密钥后
 * 可以恢复完整保护（已保存的密钥继续可用）。
 */
export const MAC_DEBUG_GUIDE = [
  '在 macOS 上自动获取密钥，需要先关闭一次系统的「调试限制」（其它系统保护保持开启）：',
  '1. 进入恢复模式：Apple 芯片的 Mac 关机后长按电源键；Intel Mac 开机时按住 Command-R。',
  '2. 打开「实用工具 → 终端」，运行 csrutil enable --without debug，然后重启。',
  '3. 确认已安装 Xcode 命令行工具（终端运行 xcode-select --install），再回到 Weport 点「自动获取」。Weport 会重新打开微信，登录后即可取得密钥。',
  '4. 取得密钥后，可以再次进入恢复模式运行 csrutil enable 恢复完整保护。',
  '这项功能仍在测试中。也可以直接在「连接微信」中手动填入数据库密钥。',
].join('\n')

export class KeyServiceMac {
  private koffi: any = null
  private lib: any = null
  private initialized = false

  private GetDbKey: any = null
  private ListWeChatProcesses: any = null
  private libSystem: any = null
  private machTaskSelf: any = null
  private taskForPid: any = null
  private machVmRegion: any = null
  private machVmReadOverwrite: any = null
  private machPortDeallocate: any = null
  private _needsElevation = false
  /**
   * Which layer of the image memory scan failed last (issue #15).
   *
   * The scan used to return a bare `null` after a 60 s wait, so "WeChat has no
   * get-task-allow entitlement", "the shipped helper is quarantined" and "the user
   * never opened an image" all produced the same useless line. Recording the layer
   * is what lets the failure carry a next step.
   */
  private imageScanDiagnostic = ''
  private restrictedFailureCount = 0
  private restrictedFailureAt = 0
  private readonly restrictedFailureWindowMs = 8 * 60_000

  private getHelperPath(): string {
    const isPackaged = app.isPackaged
    const archDir = process.arch === 'arm64' ? 'arm64' : 'x64'
    const candidates: string[] = []

    if (process.env.WX_KEY_HELPER_PATH) {
      candidates.push(process.env.WX_KEY_HELPER_PATH)
    }

    if (isPackaged) {
      candidates.push(join(process.resourcesPath, 'resources', 'key', 'macos', archDir, 'xkey_helper'))
      candidates.push(join(process.resourcesPath, 'resources', 'key', 'macos', 'universal', 'xkey_helper'))
      candidates.push(join(process.resourcesPath, 'resources', 'key', 'macos', 'xkey_helper'))
      candidates.push(join(process.resourcesPath, 'resources', 'xkey_helper'))
      candidates.push(join(process.resourcesPath, 'xkey_helper'))
    } else {
      const cwd = process.cwd()
      candidates.push(join(cwd, 'resources', 'key', 'macos', archDir, 'xkey_helper'))
      candidates.push(join(cwd, 'resources', 'key', 'macos', 'universal', 'xkey_helper'))
      candidates.push(join(cwd, 'resources', 'key', 'macos', 'xkey_helper'))
      candidates.push(join(cwd, 'resources', 'xkey_helper'))
      candidates.push(join(cwd, 'Xkey', 'build', 'xkey_helper'))
      candidates.push(join(app.getAppPath(), 'resources', 'key', 'macos', archDir, 'xkey_helper'))
      candidates.push(join(app.getAppPath(), 'resources', 'key', 'macos', 'universal', 'xkey_helper'))
      candidates.push(join(app.getAppPath(), 'resources', 'key', 'macos', 'xkey_helper'))
      candidates.push(join(app.getAppPath(), 'resources', 'xkey_helper'))
    }

    for (const path of candidates) {
      if (existsSync(path)) return path
    }

    throw new Error('xkey_helper not found')
  }

  private getImageScanHelperPath(): string {
    const isPackaged = app.isPackaged
    const archDir = process.arch === 'arm64' ? 'arm64' : 'x64'
    const candidates: string[] = []

    if (isPackaged) {
      candidates.push(join(process.resourcesPath, 'resources', 'key', 'macos', archDir, 'image_scan_helper'))
      candidates.push(join(process.resourcesPath, 'resources', 'key', 'macos', 'universal', 'image_scan_helper'))
      candidates.push(join(process.resourcesPath, 'resources', 'key', 'macos', 'image_scan_helper'))
      candidates.push(join(process.resourcesPath, 'resources', 'image_scan_helper'))
      candidates.push(join(process.resourcesPath, 'image_scan_helper'))
    } else {
      const cwd = process.cwd()
      candidates.push(join(cwd, 'resources', 'key', 'macos', archDir, 'image_scan_helper'))
      candidates.push(join(cwd, 'resources', 'key', 'macos', 'universal', 'image_scan_helper'))
      candidates.push(join(cwd, 'resources', 'key', 'macos', 'image_scan_helper'))
      candidates.push(join(cwd, 'resources', 'image_scan_helper'))
      candidates.push(join(app.getAppPath(), 'resources', 'key', 'macos', archDir, 'image_scan_helper'))
      candidates.push(join(app.getAppPath(), 'resources', 'key', 'macos', 'universal', 'image_scan_helper'))
      candidates.push(join(app.getAppPath(), 'resources', 'key', 'macos', 'image_scan_helper'))
      candidates.push(join(app.getAppPath(), 'resources', 'image_scan_helper'))
    }

    for (const path of candidates) {
      if (existsSync(path)) return path
    }

    throw new Error('image_scan_helper not found')
  }

  private getDylibPath(): string {
    const isPackaged = app.isPackaged
    const archDir = process.arch === 'arm64' ? 'arm64' : 'x64'
    const candidates: string[] = []

    if (process.env.WX_KEY_DYLIB_PATH) {
      candidates.push(process.env.WX_KEY_DYLIB_PATH)
    }

    if (isPackaged) {
      candidates.push(join(process.resourcesPath, 'resources', 'key', 'macos', archDir, 'libwx_key.dylib'))
      candidates.push(join(process.resourcesPath, 'resources', 'key', 'macos', 'universal', 'libwx_key.dylib'))
      candidates.push(join(process.resourcesPath, 'resources', 'key', 'macos', 'libwx_key.dylib'))
      candidates.push(join(process.resourcesPath, 'resources', 'libwx_key.dylib'))
      candidates.push(join(process.resourcesPath, 'libwx_key.dylib'))
    } else {
      const cwd = process.cwd()
      candidates.push(join(cwd, 'resources', 'key', 'macos', archDir, 'libwx_key.dylib'))
      candidates.push(join(cwd, 'resources', 'key', 'macos', 'universal', 'libwx_key.dylib'))
      candidates.push(join(cwd, 'resources', 'key', 'macos', 'libwx_key.dylib'))
      candidates.push(join(cwd, 'resources', 'libwx_key.dylib'))
      candidates.push(join(app.getAppPath(), 'resources', 'key', 'macos', archDir, 'libwx_key.dylib'))
      candidates.push(join(app.getAppPath(), 'resources', 'key', 'macos', 'universal', 'libwx_key.dylib'))
      candidates.push(join(app.getAppPath(), 'resources', 'key', 'macos', 'libwx_key.dylib'))
      candidates.push(join(app.getAppPath(), 'resources', 'libwx_key.dylib'))
    }

    for (const path of candidates) {
      if (existsSync(path)) return path
    }

    throw new Error('libwx_key.dylib not found')
  }

  async initialize(): Promise<void> {
    if (this.initialized) return

    try {
      this.koffi = require('koffi')
      const dylibPath = this.getDylibPath()

      if (!existsSync(dylibPath)) {
        throw new Error('libwx_key.dylib not found: ' + dylibPath)
      }

      this.lib = this.koffi.load(dylibPath)

      this.GetDbKey = this.lib.func('const char* GetDbKey()')
      this.ListWeChatProcesses = this.lib.func('const char* ListWeChatProcesses()')

      this.initialized = true
    } catch (e: any) {
      throw new Error('Failed to initialize KeyServiceMac: ' + e.message)
    }
  }

  private async checkSipStatus(): Promise<{ enabled: boolean; error?: string }> {
    try {
      const { stdout } = await execFileAsync('/usr/bin/csrutil', ['status'])
      const enabled = stdout.toLowerCase().includes('enabled')
      return { enabled }
    } catch (e: any) {
      return { enabled: false, error: e.message }
    }
  }

  /**
   * SIP can block task_for_pid for an ad-hoc/unentitled helper, but it does
   * not prove that every key-capture path will fail (the elevated helper may
   * still work).  Keep the diagnostic focused on permission-shaped errors so
   * version/signature failures are not misreported as a SIP problem.
   */
  private isSipPermissionFailure(code?: string, detail?: string): boolean {
    const normalizedCode = String(code || '').toUpperCase()
    const normalizedDetail = String(detail || '').toLowerCase()
    if (normalizedCode === 'ATTACH_FAILED') return true
    return normalizedDetail.includes('task_for_pid')
      || normalizedDetail.includes('permission')
      || normalizedDetail.includes('patch_breakpoint_failed')
      || normalizedDetail.includes('thread_get_state_failed')
  }

  /**
   * `task_for_pid` 失败时给用户的那句话。
   *
   * v1.0.1 之前这里写的是「请确认当前运行程序已正确签名并包含调试 entitlements，
   * 优先使用打包版」。

   * 那句话是**错的**，而且会把人引到死路上：
   *
   * - `get-task-allow`（以及硬化运行时）是**被附加方**的属性。正式版微信 4.x 是
   *   加固签名 + 沙盒进程，不带 `get-task-allow`，因此内核会拒绝**任何**调用方的
   *   `task_for_pid` —— 包括 root、包括一个带 `com.apple.security.cs.debugger`
   *   的、已正确签名的 Weport.app。把 Weport 签得再好，也改不了对面缺的那个
   *   entitlement。
   * - 「隐私与安全性 → 开发者工具」里的开关只决定系统是否信任一个调试器
   *   （`DevToolsSecurity`），它同样不改变目标的 entitlement。
   *
   * 所以这条提示必须：说清原因在微信一侧、说明签名/关 SIP 都不解决问题，并把
   * 用户指到真正能走通的路（手动填密钥 / 磁盘推导图片密钥）。
   */
  private getSipPermissionHint(): string {
    return MAC_DEBUG_GUIDE
  }

  async autoGetDbKey(
    timeoutMs = 60_000,
    onStatus?: (message: string, level: number) => void
  ): Promise<DbKeyResult> {
    let sipEnabled = false
    try {
      // SIP 是能力提示而不是硬门槛：管理员 helper 可能在 SIP 开启时成功，
      // 因此先尝试完整流程，只有权限形态的失败才追加针对性排障提示。
      const sipStatus = await this.checkSipStatus()
      sipEnabled = sipStatus.enabled
      if (sipStatus.enabled) {
        onStatus?.('检测到系统完整性保护已开启，先尝试管理员授权流程...', 0)
      } else if (sipStatus.error) {
        console.warn('[KeyServiceMac] 无法读取 SIP 状态，将继续尝试密钥流程:', sipStatus.error)
      }

      // v1.3.5（实验）：调试限制已关闭时，改为在微信登录时捕获密钥。这条路不依赖微信版本，
      // 也不附加正在运行的微信（那一步对加固签名的微信总是被拒绝）。
      const csr = await readCsrutilStatus()
      if (csr.debuggingAllowed) {
        onStatus?.('调试限制已关闭，将在微信登录时获取密钥…', 0)
        const captured = await captureDbKeyWithLldb({ timeoutMs: Math.max(timeoutMs, 180_000), onStatus })
        console.log('[KeyServiceMac] lldb capture:', captured.steps.join(' | '))
        if (captured.success && captured.key) {
          this.resetRestrictedFailureState()
          onStatus?.('密钥获取成功', 1)
          return { success: true, key: captured.key }
        }
        const message = `${captured.error || '没有取得密钥'}\n也可以在「连接微信」中手动填入数据库密钥。`
        onStatus?.(message, 2)
        return { success: false, error: message }
      }

      onStatus?.('正在获取数据库密钥...', 0)
      onStatus?.('正在请求管理员授权并执行 helper...', 0)
      let parsed: { success: boolean; key?: string; code?: string; detail?: string; raw: string }
      try {
        const elevatedResult = await this.getDbKeyByHelperElevated(timeoutMs, onStatus)
        parsed = this.parseDbKeyResult(elevatedResult)
        console.log('[KeyServiceMac] GetDbKey elevated result:', { success: parsed.success, code: parsed.code })
      } catch (e: any) {
        const msg = `${e?.message || e}`
        if (msg.includes('(-128)') || msg.includes('User canceled')) {
          return { success: false, error: '已取消管理员授权' }
        }
        throw e
      }

      if (!parsed.success) {
        let errorMsg = this.enrichDbKeyErrorMessage(
          this.mapDbKeyErrorMessage(parsed.code, parsed.detail),
          parsed.code,
          parsed.detail
        )
        if (this.isSipPermissionFailure(parsed.code, parsed.detail) || parsed.code === 'SCAN_FAILED') {
          errorMsg = `${errorMsg}\n${this.getSipPermissionHint()}`
        }
        onStatus?.(errorMsg, 2)
        return { success: false, error: errorMsg }
      }

      this.resetRestrictedFailureState()
      onStatus?.('密钥获取成功', 1)
      return { success: true, key: parsed.key }
    } catch (e: any) {
      console.error('[KeyServiceMac] Error:', e)
      console.error('[KeyServiceMac] Stack:', e.stack)
      const rawError = `${e?.message || e || ''}`.trim()
      let resolvedError = this.resolveUnexpectedDbKeyErrorMessage(rawError)
      if (sipEnabled) {
        const inferred = this.extractDbKeyErrorFromAnyText(rawError)
        if (this.isSipPermissionFailure(inferred.code, inferred.detail) || /task_for_pid|permission denied/i.test(rawError)) {
          resolvedError = `${resolvedError}\n${this.getSipPermissionHint()}`
        }
      }
      onStatus?.(resolvedError, 2)
      return { success: false, error: resolvedError }
    }
  }

  private parseDbKeyResult(raw: any): { success: boolean; key?: string; code?: string; detail?: string; raw: string } {
    const text = typeof raw === 'string' ? raw : ''
    if (!text) return { success: false, code: 'UNKNOWN', raw: text }
    if (!text.startsWith('ERROR:')) return { success: true, key: text, raw: text }

    const parts = text.split(':')
    return {
      success: false,
      code: parts[1] || 'UNKNOWN',
      detail: parts.slice(2).join(':') || undefined,
      raw: text
    }
  }

  private async getDbKeyParsed(
    timeoutMs: number,
    onStatus?: (message: string, level: number) => void
  ): Promise<{ success: boolean; key?: string; code?: string; detail?: string; raw: string }> {
    const helperResult = await this.getDbKeyByHelper(timeoutMs, onStatus)
    return this.parseDbKeyResult(helperResult)
  }

  private resetRestrictedFailureState(): void {
    this.restrictedFailureCount = 0
    this.restrictedFailureAt = 0
  }

  private markRestrictedFailureAndGetCount(): number {
    const now = Date.now()
    if (now - this.restrictedFailureAt > this.restrictedFailureWindowMs) {
      this.restrictedFailureCount = 0
    }
    this.restrictedFailureAt = now
    this.restrictedFailureCount += 1
    return this.restrictedFailureCount
  }

  private isRestrictedEnvironmentFailure(code?: string, detail?: string): boolean {
    const normalizedCode = String(code || '').toUpperCase()
    const normalizedDetail = String(detail || '').toLowerCase()
    if (!normalizedCode && !normalizedDetail) return false

    if (normalizedCode === 'SCAN_FAILED') {
      return normalizedDetail.includes('sink pattern not found')
        || normalizedDetail.includes('no suitable module found')
    }

    if (normalizedCode === 'HOOK_FAILED') {
      return normalizedDetail.includes('patch_breakpoint_failed')
        || normalizedDetail.includes('thread_get_state_failed')
        || normalizedDetail.includes('native hook failed')
    }

    if (normalizedCode === 'ATTACH_FAILED') {
      return normalizedDetail.includes('task_for_pid:5')
        || normalizedDetail.includes('thread_get_state_failed')
    }

    return normalizedDetail.includes('patch_breakpoint_failed')
      || normalizedDetail.includes('thread_get_state_failed')
      || normalizedDetail.includes('sink pattern not found')
      || normalizedDetail.includes('no suitable module found')
  }

  /**
   * 内存扫描/Hook 类失败的恢复建议。
   *
   * 「降级微信到 4.1.8.100」是原 WeFlow 时代的经验值，对**内存特征扫描**这一类
   * 失败有用（特征随版本变），所以保留；但它对 `task_for_pid` 那一类无效 ——
   * 那边的问题是系统拒绝附加（见 getSipPermissionHint），换哪个微信版本都一样。
   * 这里把两件事分开说，用户才不会拿着"降级微信"的步骤去撞一堵不会开的墙。
   */
  private getMacRecoveryHint(isRepeatedFailure: boolean): string {
    const steps = isRepeatedFailure
      ? '建议步骤：先退出微信并重启电脑，再尝试一次。若仍提示版本不匹配，可暂时安装微信 4.1.8.100 重试，获取密钥后再升级。'
      : '建议步骤：先重启电脑，再尝试自动获取。若仍提示版本不匹配，可暂时安装微信 4.1.8.100 重试，获取密钥后再升级。'
    return `${steps}\n请不要连续重试，以免触发微信安全模式或系统内存保护。`
  }

  private simplifyDbKeyDetail(detail?: string): string {
    const raw = String(detail || '')
      .replace(/^WF_OK::/i, '')
      .replace(/^WF_ERR::/i, '')
      .replace(/\r?\n/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!raw) return ''

    const keys = [
      'No suitable module found',
      'Sink pattern not found',
      'patch_breakpoint_failed',
      'thread_get_state_failed',
      'task_for_pid:5',
      'attach_wait_timeout',
      'HOOK_TIMEOUT',
      'FRIDA_TIMEOUT'
    ]
    for (const key of keys) {
      if (raw.includes(key)) return key
    }

    const stripped = raw
      .replace(/\[xkey_helper\]/gi, ' ')
      .replace(/\[debug\]/gi, ' ')
      .replace(/\[\*\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!stripped) return ''
    return stripped.length > 140 ? `${stripped.slice(0, 140)}...` : stripped
  }

  private extractDbKeyErrorFromAnyText(text?: string): { code?: string; detail?: string } {
    const raw = String(text || '')
    if (!raw) return {}

    const explicit = raw.match(/ERROR:([A-Z_]+):([^\r\n]*)/)
    if (explicit) {
      return {
        code: explicit[1] || 'UNKNOWN',
        detail: this.simplifyDbKeyDetail(explicit[2] || '')
      }
    }

    if (raw.includes('No suitable module found')) {
      return { code: 'SCAN_FAILED', detail: 'No suitable module found' }
    }
    if (raw.includes('Sink pattern not found')) {
      return { code: 'SCAN_FAILED', detail: 'Sink pattern not found' }
    }
    if (raw.includes('patch_breakpoint_failed')) {
      return { code: 'HOOK_FAILED', detail: 'patch_breakpoint_failed' }
    }
    if (raw.includes('thread_get_state_failed')) {
      return { code: 'HOOK_FAILED', detail: 'thread_get_state_failed' }
    }
    if (raw.includes('task_for_pid:5')) {
      return { code: 'ATTACH_FAILED', detail: 'task_for_pid:5' }
    }

    return {}
  }

  private resolveUnexpectedDbKeyErrorMessage(rawError?: string): string {
    const text = String(rawError || '').trim()
    const { code, detail } = this.extractDbKeyErrorFromAnyText(text)
    if (code) {
      const mapped = this.mapDbKeyErrorMessage(code, detail)
      return this.enrichDbKeyErrorMessage(mapped, code, detail)
    }

    if (text.includes('helper timeout')) {
      return '获取密钥超时：请保持微信前台并进行一次会话操作后重试。'
    }
    if (text.includes('helper returned empty output') || text.includes('invalid json')) {
      return '获取失败：helper 未返回可识别结果，请彻底退出微信后重启电脑再试。'
    }
    if (text.includes('xkey_helper not found')) {
      return '获取失败：未找到 xkey_helper，请重新安装 Weport 后重试。'
    }
    return '自动获取密钥失败：环境可能受限或版本暂未适配，请稍后重试。'
  }

  private enrichDbKeyErrorMessage(baseMessage: string, code?: string, detail?: string): string {
    if (!this.isRestrictedEnvironmentFailure(code, detail)) return baseMessage

    const failureCount = this.markRestrictedFailureAndGetCount()
    if (failureCount >= 2) {
      return `${baseMessage}\n检测到连续失败，疑似已进入受限状态。请先彻底退出微信并重启电脑，再按下方步骤处理。\n${this.getMacRecoveryHint(true)}`
    }
    return `${baseMessage}\n${this.getMacRecoveryHint(false)}`
  }

  /**
   * 平台观测（v1.2 双模式编排的自检输入）。
   *
   * macOS **没有**免登录扫描路径：微信是加固签名 + 沙盒进程，`task_for_pid` 会被
   * 系统拒绝（V12 §1.3 / D2 / K8）。这里只如实报告"微信在不在 / helper 在不在"，
   * 不假装支持扫描。
   */
  async observePlatform(): Promise<{
    wechatInstalled: boolean
    wechatPids: number[]
    hookHelperAvailable: boolean | null
    wechatVersion: string | null
  }> {
    let pid: number | null = null
    try {
      const found = await this.getWeChatPid()
      pid = found && found > 0 ? found : null
    } catch { /* noop */ }
    let helper: boolean | null = null
    try {
      helper = existsSync(this.getHelperPath())
    } catch {
      helper = false
    }
    return { wechatInstalled: true, wechatPids: pid ? [pid] : [], hookHelperAvailable: helper, wechatVersion: null }
  }

  private async getWeChatPid(): Promise<number> {
    try {
      // 优先使用 pgrep -x 精确匹配进程名
      try {
        const { stdout } = await execFileAsync('/usr/bin/pgrep', ['-x', 'WeChat'])
        const ids = stdout.split(/\r?\n/).map(s => parseInt(s.trim(), 10)).filter(n => Number.isFinite(n) && n > 0)
        if (ids.length > 0) return Math.max(...ids)
      } catch {
        // ignore and fallback
      }

      // pgrep -f 匹配完整命令行路径（打包后 pgrep -x 可能失败时的备选）
      try {
        const { stdout } = await execFileAsync('/usr/bin/pgrep', ['-f', 'WeChat.app/Contents/MacOS/WeChat'])
        const ids = stdout.split(/\r?\n/).map(s => parseInt(s.trim(), 10)).filter(n => Number.isFinite(n) && n > 0)
        if (ids.length > 0) return Math.max(...ids)
      } catch {
        // ignore and fallback to ps
      }

      const { stdout } = await execFileAsync('/bin/ps', ['-A', '-o', 'pid,comm,command'])
      const lines = stdout.split('\n').slice(1)

      const candidates: Array<{ pid: number; comm: string; command: string }> = []
      for (const line of lines) {
        const match = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/)
        if (!match) continue

        const pid = parseInt(match[1], 10)
        const comm = match[2]
        const command = match[3]

        // 打包后 command 列可能被截断或为空，同时检查 comm 列
        const pathMatch = command.includes('/Applications/WeChat.app/Contents/MacOS/WeChat') ||
                          command.includes('/Contents/MacOS/WeChat') ||
                          comm === 'WeChat'
        if (pathMatch) candidates.push({ pid, comm, command })
      }

      if (candidates.length === 0) throw new Error('WeChat process not found')

      const filtered = candidates.filter(p => {
        const cmd = p.command
        return !cmd.includes('WeChatAppEx.app/') &&
               !cmd.includes('/WeChatAppEx') &&
               !cmd.includes(' WeChatAppEx') &&
               !cmd.includes('crashpad_handler') &&
               !cmd.includes('Helper') &&
               p.comm !== 'WeChat Helper'
      })
      if (filtered.length === 0) throw new Error('No valid WeChat main process found')

      const preferredMain = filtered.filter(p =>
        p.command.includes('/Contents/MacOS/WeChat') || p.comm === 'WeChat'
      )
      const selectedPool = preferredMain.length > 0 ? preferredMain : filtered
      const selected = selectedPool.reduce((max, p) => p.pid > max.pid ? p : max)
      return selected.pid
    } catch (e: any) {
      throw new Error('Failed to get WeChat PID: ' + e.message)
    }
  }

  private async getDbKeyByHelper(
    timeoutMs: number,
    onStatus?: (message: string, level: number) => void
  ): Promise<string> {
    const helperPath = this.getHelperPath()
    const waitMs = Math.max(timeoutMs, 30_000)
    const timeoutSec = Math.ceil(waitMs / 1000) + 30
    const pid = await this.getWeChatPid()
    onStatus?.(`已找到微信进程 PID=${pid}，正在定位目标函数...`, 0)
    // 最佳努力清理同路径残留 helper（普通权限）
    try { await execFileAsync('/usr/bin/pkill', ['-f', helperPath], { timeout: 2000 }) } catch { }
    
    return await new Promise<string>((resolve, reject) => {
      // xkey_helper 参数协议：helper <pid> [timeout_ms]
      const child = spawn(helperPath, [String(pid), String(waitMs)], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let stdoutBuf = ''
      let stderrBuf = ''
      let settled = false
      let killTimer: ReturnType<typeof setTimeout> | null = null
      let pidNotified = false
      let locatedNotified = false
      let hookNotified = false

      const done = (fn: () => void) => {
        if (settled) return
        settled = true
        if (killTimer) clearTimeout(killTimer)
        fn()
      }

      const processHelperLine = (line: string) => {
        if (!line) return
        console.log('[KeyServiceMac][helper][stderr]', redactSecretsInText(line))
        const pidMatch = line.match(/Selected PID=(\d+)/)
        if (pidMatch && !pidNotified) {
          pidNotified = true
          onStatus?.(`已找到微信进程 PID=${pidMatch[1]}，正在定位目标函数...`, 0)
        }
        if (!locatedNotified && (line.includes('strict hit=') || line.includes('sink matched by strict semantic signature'))) {
          locatedNotified = true
          onStatus?.('已定位到目标函数，正在安装 Hook...', 0)
        }
        if (line.includes('hook installed @')) {
          hookNotified = true
          onStatus?.('Hook 已安装，等待微信触发密钥调用...', 0)
        }
        if (line.includes('[MASTER] hex64=')) {
          onStatus?.('检测到密钥回调，正在回填...', 0)
        }
      }

      child.stdout.on('data', (chunk: Buffer | string) => {
        const data = chunk.toString()
        stdout += data
        stdoutBuf += data
        const parts = stdoutBuf.split(/\r?\n/)
        stdoutBuf = parts.pop()!
      })

      child.stderr.on('data', (chunk: Buffer | string) => {
        const data = chunk.toString()
        stderr += data
        stderrBuf += data
        const parts = stderrBuf.split(/\r?\n/)
        stderrBuf = parts.pop()!
        for (const line of parts) processHelperLine(line.trim())
      })

      child.on('error', (err) => {
        done(() => reject(err))
      })

      child.on('close', () => {
        if (stderrBuf.trim()) processHelperLine(stderrBuf.trim())

        const lines = stdout.split(/\r?\n/).map(x => x.trim()).filter(Boolean)
        const last = lines[lines.length - 1]
        if (!last) {
          done(() => reject(new Error(stderr.trim() || 'helper returned empty output')))
          return
        }

        let payload: any
        try {
          payload = JSON.parse(last)
        } catch {
          done(() => reject(new Error('helper returned invalid json: ' + last)))
          return
        }

        if (payload?.success === true && typeof payload?.key === 'string') {
          if (!hookNotified) {
            onStatus?.('Hook 已触发，正在回填密钥...', 0)
          }
          done(() => resolve(payload.key))
          return
        }
        if (typeof payload?.result === 'string') {
          done(() => resolve(payload.result))
          return
        }
        done(() => reject(new Error('helper json missing key/result')))
      })

      killTimer = setTimeout(() => {
        try { child.kill('SIGTERM') } catch { }
        done(() => reject(new Error(`helper timeout after ${waitMs}ms`)))
      }, waitMs + 10_000)
    })
  }

  private shellSingleQuote(text: string): string {
    return `'${String(text).replace(/'/g, `'\\''`)}'`
  }

  private collectMacKeyArtifactPaths(primaryBinaryPath: string): string[] {
    const baseDir = dirname(primaryBinaryPath)
    const names = ['xkey_helper', 'image_scan_helper', 'xkey_helper_macos', 'libwx_key.dylib']
    const unique: string[] = []
    for (const name of names) {
      const full = join(baseDir, name)
      if (!existsSync(full)) continue
      if (!unique.includes(full)) unique.push(full)
    }
    if (existsSync(primaryBinaryPath) && !unique.includes(primaryBinaryPath)) {
      unique.unshift(primaryBinaryPath)
    }
    return unique
  }

  private ensureExecutableBitsBestEffort(paths: string[]): void {
    for (const p of paths) {
      try {
        const mode = statSync(p).mode
        if ((mode & 0o111) !== 0) continue
        chmodSync(p, mode | 0o111)
      } catch {
        // ignore: 可能无权限（例如 /Applications 下 root-owned 的 .app）
      }
    }
  }

  private async ensureExecutableBitsWithElevation(paths: string[], timeoutMs: number): Promise<void> {
    const existing = paths.filter(p => existsSync(p))
    if (existing.length === 0) return

    const quotedPaths = existing.map(p => this.shellSingleQuote(p)).join(' ')
    const timeoutSec = Math.max(30, Math.ceil(timeoutMs / 1000))
    const scriptLines = [
      `set chmodCmd to "/bin/chmod +x ${quotedPaths}"`,
      `set timeoutSec to ${timeoutSec}`,
      'with timeout of timeoutSec seconds',
      'do shell script chmodCmd with administrator privileges',
      'end timeout'
    ]

    await execFileAsync('/usr/bin/osascript', scriptLines.flatMap(line => ['-e', line]), {
      timeout: timeoutMs + 10_000
    })
  }

  private async getDbKeyByHelperElevated(
    timeoutMs: number,
    onStatus?: (message: string, level: number) => void
  ): Promise<string> {
    const helperPath = this.getHelperPath()
    const artifactPaths = this.collectMacKeyArtifactPaths(helperPath)
    this.ensureExecutableBitsBestEffort(artifactPaths)
    const waitMs = Math.max(timeoutMs, 30_000)
    const timeoutSec = Math.ceil(waitMs / 1000) + 30
    const pid = await this.getWeChatPid()
    const chmodPart = artifactPaths.length > 0
      ? `/bin/chmod +x ${artifactPaths.map(p => this.shellSingleQuote(p)).join(' ')}`
      : ''
    const runPart = `${this.shellSingleQuote(helperPath)} ${pid} ${waitMs}`
    const privilegedCmd = chmodPart ? `${chmodPart} && ${runPart}` : runPart
    // 用 AppleScript 的 quoted form 组装命令，避免复杂 shell 拼接导致整条失败
    // 通过 try/on error 回传详细错误，避免只看到 "Command failed"
    const scriptLines = [
      `set cmd to ${JSON.stringify(privilegedCmd)}`,
      `set timeoutSec to ${timeoutSec}`,
      'try',
      'with timeout of timeoutSec seconds',
      'set outText to do shell script (cmd & " 2>&1") with administrator privileges',
      'end timeout',
      'return "WF_OK::" & outText',
      'on error errMsg number errNum partial result pr',
      'return "WF_ERR::" & errNum & "::" & errMsg & "::" & (pr as text)',
      'end try'
    ]
    let stdout = ''
    try {
      const result = await execFileAsync('/usr/bin/osascript', scriptLines.flatMap(line => ['-e', line]), {
        timeout: waitMs + 20_000
      })
      stdout = result.stdout
    } catch (e: any) {
      const msg = `${e?.stderr || ''}\n${e?.stdout || ''}\n${e?.message || ''}`.trim()
      throw new Error(msg || 'elevated helper execution failed')
    }

    const lines = String(stdout).split(/\r?\n/).map(x => x.trim()).filter(Boolean)
    if (!lines.length) throw new Error('elevated helper returned empty output')
    const joined = lines.join('\n')

    if (joined.startsWith('WF_ERR::')) {
      const parts = joined.split('::')
      const errNum = parts[1] || 'unknown'
      const errMsg = parts[2] || 'unknown'
      const partial = parts.slice(3).join('::')
      if (errNum === '-128' || String(errMsg).includes('User canceled')) {
        throw new Error('User canceled')
      }
      const inferred = this.extractDbKeyErrorFromAnyText(`${errMsg}\n${partial}`)
      if (inferred.code) return `ERROR:${inferred.code}:${inferred.detail || ''}`
      throw new Error(`elevated helper failed: errNum=${errNum}, errMsg=${this.simplifyDbKeyDetail(errMsg) || 'unknown'}`)
    }
    const normalizedOutput = joined.startsWith('WF_OK::') ? joined.slice('WF_OK::'.length) : joined

    // 从所有行里提取所有 JSON 对象（同一行可能有多个拼接），找含 key/result 的那个
    const extractJsonObjects = (s: string): any[] => {
      const results: any[] = []
      const re = /\{[^{}]*\}/g
      let m: RegExpExecArray | null
      while ((m = re.exec(s)) !== null) {
        try { results.push(JSON.parse(m[0])) } catch { }
      }
      return results
    }
    const fullOutput = normalizedOutput
    const allJson = extractJsonObjects(fullOutput)
    // 优先找 success=true && key 字段
    const successPayload = allJson.find(p => p?.success === true && typeof p?.key === 'string')
    if (successPayload) return successPayload.key
    // 其次找 result 字段
    const resultPayload = allJson.find(p => typeof p?.result === 'string')
    if (resultPayload) return resultPayload.result
    const inferred = this.extractDbKeyErrorFromAnyText(normalizedOutput)
    if (inferred.code) return `ERROR:${inferred.code}:${inferred.detail || ''}`
    throw new Error('elevated helper returned invalid output')
  }

  private mapDbKeyErrorMessage(code?: string, detail?: string): string {
    const normalizedDetail = this.simplifyDbKeyDetail(detail)
    if (code === 'PROCESS_NOT_FOUND') return '微信进程未运行'
    if (code === 'ATTACH_FAILED') {
      const isDevElectron = process.execPath.includes('/node_modules/electron/')
      if (normalizedDetail.includes('task_for_pid:5')) {
        return isDevElectron
          ? `无法读取微信运行中的数据。正式版微信不允许其他程序附加，这不是 Weport 的问题。\n当前运行环境：${process.execPath}`
          : '无法读取微信运行中的数据。正式版微信不允许其他程序附加，这不是 Weport 的问题。'
      }
      if (normalizedDetail.includes('thread_get_state_failed')) {
        return `无法附加到进程：系统拒绝读取线程状态（${normalizedDetail}）。`
      }
      return `无法附加到进程 (${normalizedDetail || ''})`
    }
    if (code === 'FRIDA_FAILED') {
      if (normalizedDetail.includes('FRIDA_TIMEOUT')) {
        return '定位已成功但在等待时间内未捕获到密钥调用。请保持微信前台并进行一次会话/数据库访问后重试。'
      }
      return `Frida 语义定位失败 (${normalizedDetail || ''})`
    }
    if (code === 'HOOK_FAILED') {
      if (normalizedDetail.includes('HOOK_TIMEOUT')) {
        return 'Hook 已安装，但在等待时间内未触发登录流程。请退出微信账号后重新登录，或在未登录状态下直接登录微信，完成一次登录流程后重试。'
      }
      if (normalizedDetail.includes('attach_wait_timeout')) {
        return '附加调试器超时，未能进入 Hook 阶段。请确认微信处于可交互状态并重试。'
      }
      if (normalizedDetail.includes('patch_breakpoint_failed') || normalizedDetail.includes('thread_get_state_failed')) {
        return `原生 Hook 失败：检测到系统调试权限或内存保护冲突（${normalizedDetail}）。`
      }
      return `原生 Hook 失败 (${normalizedDetail || ''})`
    }
    if (code === 'HOOK_TARGET_ONLY') {
      return '当前版本还不支持这种自动获取方式。请改用登录时自动获取，或手动填写密钥。'
    }
    if (code === 'SCAN_FAILED') {
      if (!normalizedDetail) {
        return '内存扫描失败：未匹配到可用特征。可能是当前微信版本更新导致，请升级 Weport 后重试。'
      }
      if (normalizedDetail.includes('Sink pattern not found')) {
        return '扫描未找到可用的密钥。当前微信版本可能暂不支持；请先升级 Weport，或手动填写密钥。'
      }
      if (normalizedDetail.includes('No suitable module found')) {
        return '内存扫描失败：未找到可扫描的微信主模块。请确认微信已完整启动并保持前台；若仍失败，优先尝试微信 4.1.7。'
      }
      return `内存扫描失败：${normalizedDetail}`
    }
    return '未知错误'
  }

  private async enableDebugPermissionWithPrompt(): Promise<boolean> {
    const script = [
      'do shell script "/usr/sbin/DevToolsSecurity -enable" with administrator privileges'
    ]

    try {
      await execFileAsync('/usr/bin/osascript', script.flatMap(line => ['-e', line]), {
        timeout: 30_000
      })
      return true
    } catch (e: any) {
      const msg = `${e?.stderr || ''}\n${e?.message || ''}`
      const cancelled = msg.includes('User canceled') || msg.includes('(-128)')
      if (!cancelled) {
        console.error('[KeyServiceMac] enableDebugPermissionWithPrompt failed:', msg)
      }
      return false
    }
  }

  private async openDeveloperToolsPrivacySettings(): Promise<void> {
    const url = 'x-apple.systempreferences:com.apple.preference.security?Privacy_DevTools'
    try {
      await shell.openExternal(url)
    } catch (e) {
      console.error('[KeyServiceMac] Failed to open settings page:', e)
    }
  }

  private async revealCurrentExecutableInFinder(): Promise<void> {
    try {
      shell.showItemInFolder(process.execPath)
    } catch (e) {
      console.error('[KeyServiceMac] Failed to reveal executable in Finder:', e)
    }
  }

  /**
   * macOS image-key acquisition — the DISK path (WeChat's kvcomm cache).
   *
   * WeChat 4.x writes `key_<code>_*.statistic` files under `net/kvcomm`; the image
   * keys are derived from that code plus the account id. This path attaches to no
   * process, which matters: on macOS the memory-scan path below needs
   * `task_for_pid` on WeChat, and a stock WeChat carries no `get-task-allow`
   * entitlement (see docs/macos-troubleshooting.md), so the disk path is the one
   * that can actually work for real users.
   *
   * Every failure here carries a next step. A bare "failed" leaves the user with
   * nothing to act on, and issue #15 is precisely "macOS never told me why image
   * export cannot work" — so a silent or unexplained return is the bug, not just
   * an inconvenience.
   */
  async autoGetImageKey(
    accountPath?: string,
    onStatus?: (message: string) => void,
    wxid?: string
  ): Promise<ImageKeyResult> {
    try {
      onStatus?.('正在从缓存目录扫描图片密钥...')
      const kvcommDirs = this.getKvcommCandidates(accountPath)
      const existingKvcommDirs = kvcommDirs.filter((dir) => existsSync(dir))
      const codes = this.collectKvcommCodes(accountPath)
      console.log('[KeyServiceMac] autoGetImageKey scan:', JSON.stringify({
        platform: process.platform,
        accountPath: accountPath || '(empty)',
        kvcommCandidateCount: kvcommDirs.length,
        kvcommExistingDirs: existingKvcommDirs,
        codeCount: codes.length
      }))
      if (codes.length === 0) {
        return {
          success: false,
          error: this.describeMissingKvcommCodes(existingKvcommDirs, kvcommDirs)
        }
      }

      const wxidCandidates = this.collectWxidCandidates(accountPath, wxid)
      if (wxidCandidates.length === 0) {
        return { success: false, error: '未找到可用的账号候选，请先选择正确的账号目录' }
      }

      const accountPathCandidates = this.collectAccountPathCandidates(accountPath)
      console.log('[KeyServiceMac] autoGetImageKey account dirs:', JSON.stringify({
        accountPathCandidates,
        wxidCandidates
      }))

      // 使用模板密文做验真，避免 wxid 不匹配导致快速方案算错
      if (accountPathCandidates.length > 0) {
        onStatus?.(`正在校验候选 wxid（${wxidCandidates.length} 个）...`)
        for (const candidateAccountPath of accountPathCandidates) {
          if (!existsSync(candidateAccountPath)) continue
          const template = await this._findTemplateData(candidateAccountPath, 32)
          if (!template.ciphertext) continue

          const accountDirWxid = basename(candidateAccountPath)
          const orderedWxids: string[] = []
          this.pushAccountIdCandidates(orderedWxids, accountDirWxid)
          for (const candidate of wxidCandidates) {
            this.pushAccountIdCandidates(orderedWxids, candidate)
          }

          for (const candidateWxid of orderedWxids) {
            for (const code of codes) {
              const { xorKey, aesKey } = this.deriveImageKeys(code, candidateWxid)
              if (!this.verifyDerivedAesKey(aesKey, template.ciphertext)) continue
              onStatus?.(`密钥获取成功 (wxid: ${candidateWxid}, code: ${code})`)
              return { success: true, xorKey, aesKey, verified: true }
            }
          }
        }
        return {
          success: false,
          error: [
            '图片密钥与当前账号不匹配。',
            '当前选中的账号目录可能不是最新会话，请刷新账号后重新选择并重试。',
            '查看诊断信息：',
            accountPathCandidates.length > 0
              ? `已尝试校验的账号目录：${accountPathCandidates.slice(0, 4).join('、')}`
              : '未找到可校验的账号目录（请在设置中选择正确的微信数据目录）',
            `已尝试的 wxid 候选：${wxidCandidates.slice(0, 6).join('、')}`,
            `已尝试的 code：${codes.slice(0, 6).map((c) => `key_${c}_*`).join('、')}`
          ].join('\n')
        }
      }

      // 无法获取模板密文时，回退为历史策略（优先级最高候选 + 第一条 code）。
      // 这条路径**无法校验**密钥归属，因此必须把"未校验"讲清楚，不能当作成功静默返回。
      const fallbackWxid = wxidCandidates[0]
      const fallbackCode = codes[0]
      const { xorKey, aesKey } = this.deriveImageKeys(fallbackCode, fallbackWxid)
      console.warn('[KeyServiceMac] autoGetImageKey could not verify the derived key (no template/account dir):', JSON.stringify({
        accountPath: accountPath || '(empty)',
        fallbackWxid,
        fallbackCode
      }))
      onStatus?.(`密钥已按账号推导 (wxid: ${fallbackWxid}, code: ${fallbackCode})，但目录中没有可校验的图片缓存，未能确认归属`)
      return { success: true, xorKey, aesKey, verified: false }
    } catch (e: any) {
      console.error('[KeyServiceMac] autoGetImageKey failed:', e?.stack || e)
      return { success: false, error: `未获取到图片密钥。\n${e.message}\n请确认微信已登录、数据目录选择正确，并在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」中允许 Weport 后重试。` }
    }
  }

  /**
   * macOS roots worth probing when the caller gave us no usable dbPath (issue #15).
   *
   * Without this, `autoGetImageKey` had nothing to verify a derived key against and
   * fell straight through to "return the first guess as success" — which is how a
   * macOS user ends up with a key that is saved, marked configured, and wrong, with
   * no prompt anywhere. Probing the known roots lets the verification step run.
   */
  private macXwechatRootCandidates(): string[] {
    const home = homedir()
    return [
      join(home, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Documents', 'xwechat_files'),
      join(home, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Documents', 'xwechat'),
      join(home, 'Documents', 'xwechat_files'),
      join(home, 'Documents', 'xwechat')
    ]
  }

  private describeMissingKvcommCodes(existingDirs: string[], allDirs: string[]): string {
    const lines = ['未找到图片密钥。', '微信里还没有生成图片密钥。']
    if (existingDirs.length > 0) {
      lines.push(`诊断信息：目录存在但没有可用的缓存文件（${existingDirs.slice(0, 4).join('、')}）`)
    } else {
      lines.push(`诊断信息：以下目录都不存在：${allDirs.slice(0, 4).join('、')}`)
    }
    lines.push(
      '1) 保持微信已登录并打开几张聊天图片（大图或原图）；',
      '2) 在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」中勾选 Weport 并重启 Weport；',
      '3) 回到导出页重新点击「获取图片密钥」。'
    )
    return lines.join('\n')
  }

  async autoGetImageKeyByMemoryScan(
    userDir: string,
    onProgress?: (message: string) => void
  ): Promise<ImageKeyResult> {
    this.imageScanDiagnostic = ''
    try {
      // 1. 查找模板文件获取密文和 XOR 密钥
      onProgress?.('正在查找模板文件...')
      console.log('[KeyServiceMac] autoGetImageKeyByMemoryScan:', JSON.stringify({ platform: process.platform, userDir: userDir || '(empty)' }))
      let result = await this._findTemplateData(userDir, 32)
      let { ciphertext, xorKey } = result
      
      if (ciphertext && xorKey === null) {
        onProgress?.('未找到有效密钥，尝试扫描更多文件...')
        result = await this._findTemplateData(userDir, 100)
        xorKey = result.xorKey
      }
      
      if (!ciphertext) {
        return {
          success: false,
          error: [
            '未找到可用的图片密钥。',
            '这个账号还没有可用的图片缓存。',
            '1) 在微信中打开几张聊天图片的大图；',
            '2) 确认设置里的「微信数据目录」指向当前账号；',
            '3) 重新点击「获取图片密钥」。',
            userDir ? `已扫描目录：${userDir}` : '未提供微信数据目录。'
          ].join('\n')
        }
      }
      if (xorKey === null) {
        return {
          success: false,
          error: [
            '未能从模板文件中计算出有效的 XOR 密钥。',
            '下一步：在微信中多打开几张图片（至少 3 张不同的原图）后重新获取；若仍失败，说明该账号的图片缓存尚未写入本机。'
          ].join('\n')
        }
      }

      onProgress?.(`XOR 密钥: 0x${xorKey.toString(16).padStart(2, '0')}，正在查找微信进程...`)

      // 2. 持续轮询微信 PID 与内存扫描，兼容微信崩溃后重启 PID 变化
      const deadline = Date.now() + 60_000
      let scanCount = 0
      let lastPid: number | null = null
      while (Date.now() < deadline) {
        const pid = await this.findWeChatPid()
        if (!pid) {
          onProgress?.('暂未检测到微信主进程，请确认微信已经重新打开...')
          await new Promise(r => setTimeout(r, 2000))
          continue
        }
        if (lastPid !== pid) {
          lastPid = pid
          onProgress?.(`已找到微信进程 PID=${pid}，正在扫描内存...`)
        }
        scanCount++
        onProgress?.(`第 ${scanCount} 次扫描内存，请在微信中打开图片大图...`)
        const aesKey = await this._scanMemoryForAesKey(pid, ciphertext, onProgress)
        if (aesKey) {
          onProgress?.('密钥获取成功')
          return { success: true, xorKey, aesKey }
        }
        await new Promise(r => setTimeout(r, 5000))
      }

      const diagnostic = this.imageScanDiagnostic || '未知原因'
      console.warn('[KeyServiceMac] image memory scan timed out:', JSON.stringify({ diagnostic, scanCount }))
      console.warn('[KeyServiceMac] 正式版微信不携带 get-task-allow，内存扫描路径通常无法附加进程。')
      return {
        success: false,
        error: [
          '未获取到图片密钥。',
          '没有在微信进程内存中找到可用的密钥。',
          '1) 保持微信在前台并打开几张图片大图；',
          '2) 重新点击「获取图片密钥」；',
          '3) 如果仍然失败，请在微信中打开图片后，改用从微信缓存读取密钥的方式。'
        ].join('\n')
      }
    } catch (e: any) {
      console.error('[KeyServiceMac] autoGetImageKeyByMemoryScan failed:', e?.stack || e)
      return { success: false, error: `内存扫描失败: ${e.message}\n下一步：优先改用磁盘路径（保持微信登录并打开几张图片后重新点击「获取图片密钥」）。` }
    }
  }

  private async _findTemplateData(userDir: string, limit: number = 32): Promise<{ ciphertext: Buffer | null; xorKey: number | null }> {
    const V2_MAGIC = Buffer.from([0x07, 0x08, 0x56, 0x32, 0x08, 0x07])

    const collect = (dir: string, results: string[], maxFiles: number) => {
      if (results.length >= maxFiles) return
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (results.length >= maxFiles) break
          const full = join(dir, entry.name)
          if (entry.isDirectory()) collect(full, results, maxFiles)
          else if (entry.isFile() && entry.name.endsWith('_t.dat')) results.push(full)
        }
      } catch { }
    }

    const files: string[] = []
    collect(userDir, files, limit)

    files.sort((a, b) => {
      try { return statSync(b).mtimeMs - statSync(a).mtimeMs } catch { return 0 }
    })

    let ciphertext: Buffer | null = null
    const tailCounts: Record<string, number> = {}

    for (const f of files.slice(0, 32)) {
      try {
        const data = readFileSync(f)
        if (data.length < 8) continue

        if (data.subarray(0, 6).equals(V2_MAGIC) && data.length >= 2) {
          const key = `${data[data.length - 2]}_${data[data.length - 1]}`
          tailCounts[key] = (tailCounts[key] ?? 0) + 1
        }

        if (!ciphertext && data.subarray(0, 6).equals(V2_MAGIC) && data.length >= 0x1F) {
          ciphertext = data.subarray(0xF, 0x1F)
        }
      } catch { }
    }

    let xorKey: number | null = null
    let maxCount = 0
    for (const [key, count] of Object.entries(tailCounts)) {
      if (count > maxCount) { 
        maxCount = count
        const [x, y] = key.split('_').map(Number)
        const k = x ^ 0xFF
        if (k === (y ^ 0xD9)) xorKey = k
      }
    }

    return { ciphertext, xorKey }
  }

  private ensureMachApis(): boolean {
    if (this.machTaskSelf && this.taskForPid && this.machVmRegion && this.machVmReadOverwrite) return true
    try {
      if (!this.koffi) this.koffi = require('koffi')
      this.libSystem = this.koffi.load('/usr/lib/libSystem.B.dylib')
      this.machTaskSelf = this.libSystem.func('mach_task_self', 'uint32', [])
      this.taskForPid = this.libSystem.func('task_for_pid', 'int', ['uint32', 'int', this.koffi.out('uint32*')])
      this.machVmRegion = this.libSystem.func('mach_vm_region', 'int', [
        'uint32',
        this.koffi.out('uint64*'),
        this.koffi.out('uint64*'),
        'int',
        'void*',
        this.koffi.out('uint32*'),
        this.koffi.out('uint32*')
      ])
      this.machVmReadOverwrite = this.libSystem.func('mach_vm_read_overwrite', 'int', [
        'uint32',
        'uint64',
        'uint64',
        'void*',
        this.koffi.out('uint64*')
      ])
      this.machPortDeallocate = this.libSystem.func('mach_port_deallocate', 'int', ['uint32', 'uint32'])
      return true
    } catch (e) {
      console.error('[KeyServiceMac] 初始化 Mach API 失败:', e)
      return false
    }
  }

  private async _scanMemoryForAesKey(
    pid: number,
    ciphertext: Buffer,
    onProgress?: (message: string) => void
  ): Promise<string | null> {
    // 优先通过 image_scan_helper 子进程调用
    try {
      const helperPath = this.getImageScanHelperPath()
      const ciphertextHex = ciphertext.toString('hex')
      const artifactPaths = this.collectMacKeyArtifactPaths(helperPath)
      this.ensureExecutableBitsBestEffort(artifactPaths)

      // 1) 直接运行 helper（有正式签名的 debugger entitlement 时可用）
      if (!this._needsElevation) {
        const direct = await this._spawnScanHelper(helperPath, pid, ciphertextHex, false, artifactPaths)
        if (direct.key) return direct.key
        if (direct.permissionError) {
          console.warn('[KeyServiceMac] task_for_pid 权限不足，切换到 osascript 提权模式')
          this._needsElevation = true
          this.imageScanDiagnostic = 'task_for_pid 被系统拒绝（未提权的 helper 没有调试权限）'
          onProgress?.('需要管理员权限，请在弹出的对话框中输入密码...')
        }
      }

      // 2) 通过 osascript 以管理员权限运行 helper（SIP 下 ad-hoc 签名无法获取 task_for_pid）
      if (this._needsElevation) {
        try {
          await this.ensureExecutableBitsWithElevation(artifactPaths, 45_000)
        } catch (e: any) {
          console.warn('[KeyServiceMac] elevated chmod failed before image scan:', e?.message || e)
        }
        const elevated = await this._spawnScanHelper(helperPath, pid, ciphertextHex, true, artifactPaths)
        if (elevated.key) return elevated.key
        this.imageScanDiagnostic = '提权后的 image_scan_helper 仍未返回密钥（可能被微信的内存保护拒绝）'
      }
    } catch (e: any) {
      console.warn('[KeyServiceMac] image_scan_helper unavailable, fallback to Mach API:', e?.message)
      this.imageScanDiagnostic = `image_scan_helper 不可用（${e?.message || 'unknown'}）`
    }

    // fallback: 直接通过 Mach API 扫描内存（Electron 进程可能没有 task_for_pid 权限）
    if (!this.ensureMachApis()) {
      this.imageScanDiagnostic = '无法加载 Mach API（libSystem 符号不可用）'
      return null
    }

    const VM_PROT_READ = 0x1
    const VM_PROT_WRITE = 0x2
    const VM_REGION_BASIC_INFO_64 = 9
    const VM_REGION_BASIC_INFO_COUNT_64 = 9
    const KERN_SUCCESS = 0
    const MAX_REGION_SIZE = 50 * 1024 * 1024
    const CHUNK = 4 * 1024 * 1024
    const OVERLAP = 65

    const selfTask = this.machTaskSelf()
    const taskBuf = Buffer.alloc(4)
    const attachKr = this.taskForPid(selfTask, pid, taskBuf)
    const task = taskBuf.readUInt32LE(0)
    if (attachKr !== KERN_SUCCESS || !task) {
      this.imageScanDiagnostic = `task_for_pid 被拒绝（kern_return=${attachKr}；正式版微信不携带 get-task-allow，这一步在 macOS 上通常必然失败）`
      return null
    }

    try {
      const regions: Array<[number, number]> = []
      let address = 0

      while (address < 0x7FFFFFFFFFFF) {
        const addrBuf = Buffer.alloc(8)
        addrBuf.writeBigUInt64LE(BigInt(address), 0)
        const sizeBuf = Buffer.alloc(8)
        const infoBuf = Buffer.alloc(64)
        const countBuf = Buffer.alloc(4)
        countBuf.writeUInt32LE(VM_REGION_BASIC_INFO_COUNT_64, 0)
        const objectBuf = Buffer.alloc(4)

        const kr = this.machVmRegion(task, addrBuf, sizeBuf, VM_REGION_BASIC_INFO_64, infoBuf, countBuf, objectBuf)
        if (kr !== KERN_SUCCESS) break

        const base = Number(addrBuf.readBigUInt64LE(0))
        const size = Number(sizeBuf.readBigUInt64LE(0))
        const protection = infoBuf.readInt32LE(0)
        const objectName = objectBuf.readUInt32LE(0)
        if (objectName) {
          try { this.machPortDeallocate(selfTask, objectName) } catch { }
        }

        if ((protection & VM_PROT_READ) !== 0 &&
            (protection & VM_PROT_WRITE) !== 0 &&
            size > 0 &&
            size <= MAX_REGION_SIZE) {
          regions.push([base, size])
        }

        const next = base + size
        if (next <= address) break
        address = next
      }

      const totalMB = regions.reduce((sum, [, size]) => sum + size, 0) / 1024 / 1024
      onProgress?.(`扫描 ${regions.length} 个 RW 区域 (${totalMB.toFixed(0)} MB)...`)

      for (let ri = 0; ri < regions.length; ri++) {
        const [base, size] = regions[ri]
        if (ri % 20 === 0) {
          onProgress?.(`扫描进度 ${ri}/${regions.length}...`)
          await new Promise(r => setTimeout(r, 1))
        }
        let offset = 0
        let trailing: Buffer | null = null

        while (offset < size) {
          const chunkSize = Math.min(CHUNK, size - offset)
          const chunk = Buffer.alloc(chunkSize)
          const outSizeBuf = Buffer.alloc(8)
          const kr = this.machVmReadOverwrite(task, base + offset, chunkSize, chunk, outSizeBuf)
          const bytesRead = Number(outSizeBuf.readBigUInt64LE(0))
          offset += chunkSize

          if (kr !== KERN_SUCCESS || bytesRead <= 0) {
            trailing = null
            continue
          }

          const current = chunk.subarray(0, bytesRead)
          const data: Buffer = trailing ? Buffer.concat([trailing, current]) : current
          const key = this._searchAsciiKey(data, ciphertext) || this._searchUtf16Key(data, ciphertext)
          if (key) return key
          // 兜底：兼容旧 C++ 的滑窗 16-byte 扫描（严格规则 miss 时仍可命中）
          const fallbackKey = this._searchAny16Key(data, ciphertext)
          if (fallbackKey) return fallbackKey
          trailing = data.subarray(Math.max(0, data.length - OVERLAP))
        }
      }
      this.imageScanDiagnostic = `已扫描 ${regions.length} 个可写区域（RAM 读取成功），未匹配到 AES 密钥`
      return null
    } finally {
      try { this.machPortDeallocate(selfTask, task) } catch { }
    }
  }

  private _spawnScanHelper(
    helperPath: string,
    pid: number,
    ciphertextHex: string,
    elevated: boolean,
    artifactPaths: string[] = []
  ): Promise<{ key: string | null; permissionError: boolean }> {
    return new Promise((resolve, reject) => {
      let child: ReturnType<typeof spawn>
      if (elevated) {
        const chmodPart = artifactPaths.length > 0
          ? `/bin/chmod +x ${artifactPaths.map(p => this.shellSingleQuote(p)).join(' ')} && `
          : ''
        const shellCmd = `${chmodPart}${this.shellSingleQuote(helperPath)} ${pid} ${ciphertextHex}`
        child = spawn('/usr/bin/osascript', ['-e', `do shell script ${JSON.stringify(shellCmd)} with administrator privileges`],
          { stdio: ['ignore', 'pipe', 'pipe'] })
      } else {
        child = spawn(helperPath, [String(pid), ciphertextHex], { stdio: ['ignore', 'pipe', 'pipe'] })
      }
      const tag = elevated ? '[image_scan_helper:elevated]' : '[image_scan_helper]'
      let stdout = '', stderr = ''
      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
        console.log(tag, chunk.toString().trim())
      })
      child.on('error', reject)
      child.on('close', () => {
        const permissionError = !elevated && stderr.includes('task_for_pid failed')
        try {
          const lines = stdout.split(/\r?\n/).map(x => x.trim()).filter(Boolean)
          const last = lines[lines.length - 1]
          if (!last) { resolve({ key: null, permissionError }); return }
          const payload = JSON.parse(last)
          resolve({
            key: payload?.success && payload?.aesKey ? payload.aesKey : null,
            permissionError
          })
        } catch {
          resolve({ key: null, permissionError })
        }
      })
      setTimeout(() => { try { child.kill('SIGTERM') } catch {} }, elevated ? 60_000 : 30_000)
    })
  }

  private async findWeChatPid(): Promise<number | null> {
    try {
      return await this.getWeChatPid()
    } catch {
      return null
    }
  }

  cleanup(): void {
    this.lib = null
    this.initialized = false
    this.libSystem = null
    this.machTaskSelf = null
    this.taskForPid = null
    this.machVmRegion = null
    this.machVmReadOverwrite = null
    this.machPortDeallocate = null
  }

  private normalizeAccountId(value: string): string {
    const trimmed = String(value || '').trim()
    if (!trimmed) return ''

    if (trimmed.toLowerCase().startsWith('wxid_')) {
      const match = trimmed.match(/^(wxid_[^_]+)/i)
      return match?.[1] || trimmed
    }

    const suffixMatch = trimmed.match(/^(.+)_([a-zA-Z0-9]{4})$/)
    return suffixMatch ? suffixMatch[1] : trimmed
  }

  private isIgnoredAccountName(value: string): boolean {
    const lowered = String(value || '').trim().toLowerCase()
    if (!lowered) return true
    return lowered === 'xwechat_files' ||
      lowered === 'all_users' ||
      lowered === 'backup' ||
      lowered === 'wmpf' ||
      lowered === 'app_data'
  }

  private isReasonableAccountId(value: string): boolean {
    const trimmed = String(value || '').trim()
    if (!trimmed) return false
    if (trimmed.includes('/') || trimmed.includes('\\')) return false
    return !this.isIgnoredAccountName(trimmed)
  }

  private isAccountDirPath(entryPath: string): boolean {
    return existsSync(join(entryPath, 'db_storage')) ||
      existsSync(join(entryPath, 'msg')) ||
      existsSync(join(entryPath, 'FileStorage', 'Image')) ||
      existsSync(join(entryPath, 'FileStorage', 'Image2'))
  }

  private resolveXwechatRootFromPath(accountPath?: string): string | null {
    const normalized = String(accountPath || '').replace(/\\/g, '/').replace(/\/+$/, '')
    if (!normalized) return null

    // 旧路径：xwechat_files
    const marker = '/xwechat_files'
    const markerIdx = normalized.indexOf(marker)
    if (markerIdx >= 0) return normalized.slice(0, markerIdx + marker.length)

    // 新路径（微信 4.0.5+）：Application Support/com.tencent.xinWeChat/2.0b4.0.9
    const newMarkerMatch = normalized.match(/^(.*\/com\.tencent\.xinWeChat\/(?:\d+\.\d+b\d+\.\d+|\d+\.\d+\.\d+))(\/|$)/)
    if (newMarkerMatch) return newMarkerMatch[1]

    return null
  }

  private pushAccountIdCandidates(candidates: string[], value?: string): void {
    const pushUnique = (item: string) => {
      const trimmed = String(item || '').trim()
      if (!trimmed || candidates.includes(trimmed)) return
      candidates.push(trimmed)
    }

    const raw = String(value || '').trim()
    if (!this.isReasonableAccountId(raw)) return
    pushUnique(raw)
    const normalized = this.normalizeAccountId(raw)
    if (normalized && normalized !== raw && this.isReasonableAccountId(normalized)) {
      pushUnique(normalized)
    }
  }

  private cleanWxid(wxid: string): string {
    return this.normalizeAccountId(wxid)
  }

  private deriveImageKeys(code: number, wxid: string): { xorKey: number; aesKey: string } {
    const cleanedWxid = this.cleanWxid(wxid)
    const xorKey = code & 0xFF
    const dataToHash = code.toString() + cleanedWxid
    const aesKey = crypto.createHash('md5').update(dataToHash).digest('hex').substring(0, 16)
    return { xorKey, aesKey }
  }

  private collectWxidCandidates(accountPath?: string, wxidParam?: string): string[] {
    const candidates: string[] = []

    // 1) 显式传参优先
    this.pushAccountIdCandidates(candidates, wxidParam)

    if (accountPath) {
      const normalized = accountPath.replace(/\\/g, '/').replace(/\/+$/, '')
      const dirName = basename(normalized)
      // 2) 当前目录名本身就是账号目录
      this.pushAccountIdCandidates(candidates, dirName)

      // 3) 从 xwechat_files 根目录枚举全部账号目录
      const root = this.resolveXwechatRootFromPath(accountPath)
      if (root) {
        if (existsSync(root)) {
          try {
            for (const entry of readdirSync(root, { withFileTypes: true })) {
              if (!entry.isDirectory()) continue
              const entryPath = join(root, entry.name)
              if (!this.isAccountDirPath(entryPath)) continue
              this.pushAccountIdCandidates(candidates, entry.name)
            }
          } catch {
            // ignore
          }
        }
      }
    }

    if (candidates.length === 0) candidates.push('unknown')
    return candidates
  }

  private collectAccountPathCandidates(accountPath?: string): string[] {
    const candidates: string[] = []
    const pushUnique = (value?: string) => {
      const v = String(value || '').trim()
      if (!v || candidates.includes(v)) return
      candidates.push(v)
    }

    const collectFromRoot = (root: string) => {
      if (!root || !existsSync(root)) return
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const entryPath = join(root, entry.name)
          if (!this.isAccountDirPath(entryPath)) continue
          if (!this.isReasonableAccountId(entry.name)) continue
          pushUnique(entryPath)
        }
      } catch {
        // ignore
      }
    }

    if (accountPath) {
      pushUnique(accountPath)
      collectFromRoot(this.resolveXwechatRootFromPath(accountPath) || '')
    }

    // issue #15: dbPath 为空或不在 xwechat_files 下时，上面的推导一无所获，
    // 于是密钥没有任何模板可校验，只能按 candidates[0] 猜测并当成"成功"返回 ——
    // 用户看到的是一把已保存、已标记配置、但可能是错的密钥。补上 macOS 已知根目录
    // 探测，让校验步骤真正跑起来。
    if (candidates.length === 0) {
      for (const root of this.macXwechatRootCandidates()) {
        collectFromRoot(root)
        if (candidates.length > 0) break
      }
    }

    return candidates
  }

  private verifyDerivedAesKey(aesKey: string, ciphertext: Buffer): boolean {
    try {
      if (!aesKey || aesKey.length < 16 || ciphertext.length !== 16) return false
      const keyBytes = Buffer.from(aesKey, 'ascii').subarray(0, 16)
      const decipher = crypto.createDecipheriv('aes-128-ecb', keyBytes, null)
      decipher.setAutoPadding(false)
      const dec = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      if (dec[0] === 0xFF && dec[1] === 0xD8 && dec[2] === 0xFF) return true
      if (dec[0] === 0x89 && dec[1] === 0x50 && dec[2] === 0x4E && dec[3] === 0x47) return true
      if (dec[0] === 0x52 && dec[1] === 0x49 && dec[2] === 0x46 && dec[3] === 0x46) return true
      if (dec[0] === 0x77 && dec[1] === 0x78 && dec[2] === 0x67 && dec[3] === 0x66) return true
      if (dec[0] === 0x47 && dec[1] === 0x49 && dec[2] === 0x46) return true
      return false
    } catch {
      return false
    }
  }

  private collectKvcommCodes(accountPath?: string): number[] {
    const codeSet = new Set<number>()
    const pattern = /^key_(\d+)_.+\.statistic$/i

    for (const kvcommDir of this.getKvcommCandidates(accountPath)) {
      if (!existsSync(kvcommDir)) continue
      try {
        const files = readdirSync(kvcommDir)
        for (const file of files) {
          const match = file.match(pattern)
          if (!match) continue
          const code = Number(match[1])
          if (!Number.isFinite(code) || code <= 0 || code > 0xFFFFFFFF) continue
          codeSet.add(code)
        }
      } catch {
        // 忽略不可读目录，继续尝试其他候选路径
      }
    }

    return Array.from(codeSet)
  }

  private getKvcommCandidates(accountPath?: string): string[] {
    const home = homedir()
    const candidates = new Set<string>([
      // 与用户实测路径一致：Documents/xwechat_files -> Documents/app_data/net/kvcomm
      join(home, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Documents', 'app_data', 'net', 'kvcomm'),
      join(home, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Library', 'Application Support', 'com.tencent.xinWeChat', 'xwechat', 'net', 'kvcomm'),
      join(home, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Library', 'Application Support', 'com.tencent.xinWeChat', 'net', 'kvcomm'),
      join(home, 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Documents', 'xwechat', 'net', 'kvcomm')
    ])

    if (accountPath) {
      // 规则：把路径中的 xwechat_files 替换为 app_data，然后拼 net/kvcomm
      const normalized = accountPath.replace(/\\/g, '/').replace(/\/+$/, '')
      const marker = '/xwechat_files'
      const idx = normalized.indexOf(marker)
      if (idx >= 0) {
        const base = normalized.slice(0, idx)
        candidates.add(`${base}/app_data/net/kvcomm`)
      }

      // 微信 4.0.5+ 新路径推导：版本目录同级的 net/kvcomm
      const newMarkerMatch = normalized.match(/^(.*\/com\.tencent\.xinWeChat\/(?:\d+\.\d+b\d+\.\d+|\d+\.\d+\.\d+))/)
      if (newMarkerMatch) {
        const versionBase = newMarkerMatch[1]
        candidates.add(`${versionBase}/net/kvcomm`)
        // 上级目录也尝试
        const parentBase = versionBase.replace(/\/[^\/]+$/, '')
        candidates.add(`${parentBase}/net/kvcomm`)
      }

      let cursor = accountPath
      for (let i = 0; i < 6; i++) {
        candidates.add(join(cursor, 'net', 'kvcomm'))
        const next = dirname(cursor)
        if (next === cursor) break
        cursor = next
      }
    }

    return Array.from(candidates)
  }

  private _searchAsciiKey(data: Buffer, ciphertext: Buffer): string | null {
    for (let i = 0; i < data.length - 34; i++) {
      if (this._isAlphaNum(data[i])) continue
      let valid = true
      for (let j = 1; j <= 32; j++) {
        if (!this._isAlphaNum(data[i + j])) { valid = false; break }
      }
      if (!valid) continue
      if (i + 33 < data.length && this._isAlphaNum(data[i + 33])) continue
      const keyBytes = data.subarray(i + 1, i + 33)
      if (this._verifyAesKey(keyBytes, ciphertext)) return keyBytes.toString('ascii').substring(0, 16)
    }
    return null
  }

  private _searchUtf16Key(data: Buffer, ciphertext: Buffer): string | null {
    for (let i = 0; i < data.length - 65; i++) {
      let valid = true
      for (let j = 0; j < 32; j++) {
        if (data[i + j * 2 + 1] !== 0x00 || !this._isAlphaNum(data[i + j * 2])) { valid = false; break }
      }
      if (!valid) continue
      const keyBytes = Buffer.alloc(32)
      for (let j = 0; j < 32; j++) keyBytes[j] = data[i + j * 2]
      if (this._verifyAesKey(keyBytes, ciphertext)) return keyBytes.toString('ascii').substring(0, 16)
    }
    return null
  }

  private _isAlphaNum(b: number): boolean {
    return (b >= 0x61 && b <= 0x7A) || (b >= 0x41 && b <= 0x5A) || (b >= 0x30 && b <= 0x39)
  }

  private _verifyAesKey(keyBytes: Buffer, ciphertext: Buffer): boolean {
    try {
      const decipher = crypto.createDecipheriv('aes-128-ecb', keyBytes.subarray(0, 16), null)
      decipher.setAutoPadding(false)
      const dec = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      if (dec[0] === 0xFF && dec[1] === 0xD8 && dec[2] === 0xFF) return true
      if (dec[0] === 0x89 && dec[1] === 0x50 && dec[2] === 0x4E && dec[3] === 0x47) return true
      if (dec[0] === 0x52 && dec[1] === 0x49 && dec[2] === 0x46 && dec[3] === 0x46) return true
      if (dec[0] === 0x77 && dec[1] === 0x78 && dec[2] === 0x67 && dec[3] === 0x66) return true
      if (dec[0] === 0x47 && dec[1] === 0x49 && dec[2] === 0x46) return true
      return false
    } catch {
      return false
    }
  }

  // 兜底策略：遍历任意 16-byte 候选，提升 macOS 内存布局差异下的命中率
  private _searchAny16Key(data: Buffer, ciphertext: Buffer): string | null {
    for (let i = 0; i + 16 <= data.length; i++) {
      const keyBytes = data.subarray(i, i + 16)
      if (!this._verifyAesKey16Raw(keyBytes, ciphertext)) continue
      if (!this._isMostlyPrintableAscii(keyBytes)) continue
      return keyBytes.toString('ascii')
    }
    return null
  }

  private _verifyAesKey16Raw(keyBytes16: Buffer, ciphertext: Buffer): boolean {
    try {
      const decipher = crypto.createDecipheriv('aes-128-ecb', keyBytes16, null)
      decipher.setAutoPadding(false)
      const dec = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      if (dec[0] === 0xFF && dec[1] === 0xD8 && dec[2] === 0xFF) return true
      if (dec[0] === 0x89 && dec[1] === 0x50 && dec[2] === 0x4E && dec[3] === 0x47) return true
      if (dec[0] === 0x52 && dec[1] === 0x49 && dec[2] === 0x46 && dec[3] === 0x46) return true
      if (dec[0] === 0x77 && dec[1] === 0x78 && dec[2] === 0x67 && dec[3] === 0x66) return true
      if (dec[0] === 0x47 && dec[1] === 0x49 && dec[2] === 0x46) return true
      return false
    } catch {
      return false
    }
  }

  private _isMostlyPrintableAscii(keyBytes16: Buffer): boolean {
    let printable = 0
    for (const b of keyBytes16) {
      if (b >= 0x20 && b <= 0x7E) printable++
    }
    return printable >= 14
  }
}
