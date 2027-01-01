import { WcdbHostClient } from './wcdbHostClient'
import { guardWorkerCall, privacyLocks } from './privacyLockService'

/**
 * Worker 消息接口
 */
interface WorkerMessage {
  id: number
  result?: any
  error?: string
}

/**
 * WCDB 服务 (客户端代理)
 * 负责与后台 WCDB 宿主进程（WeFlow.exe 硬链接，见 wcdbHostClient.ts）通信，
 * 执行数据库操作，避免主进程阻塞。
 * 宿主进程协议与 worker_threads 完全一致，因此本文件其余逻辑保持不变。
 */
export class WcdbService {
  private worker: WcdbHostClient | null = null
  private messageId = 0
  private pending = new Map<number, { resolve: (val: any) => void; reject: (err: any) => void; timer?: NodeJS.Timeout }>()
  private resourcesPath: string | null = null
  private userDataPath: string | null = null
  private logEnabled = false
  private monitorListener: ((type: string, json: string) => void) | null = null
  private hostGeneration = 0
  private lastSpawnAt = 0
  private consecutiveFastFailures = 0
  private maintenance = false

  acquireMaintenance(): (() => void) | null {
    if (this.maintenance) return null
    this.maintenance = true
    let released = false
    return () => {
      if (released) return
      released = true
      this.maintenance = false
    }
  }

  isMaintenanceActive(): boolean { return this.maintenance }

  constructor() {}

  /**
   * 初始化 WCDB 宿主进程
   */
  getHostGeneration(): number {
    return this.hostGeneration
  }

  private initWorker() {
    if (this.worker) return

    // 背压：连续快死快拉（<10s 内）超过 3 次则指数退避，避免缺失运行库时的无限拉起循环
    const now = Date.now()
    if (this.consecutiveFastFailures >= 3) {
      const backoffMs = Math.min(30000, 1000 * Math.pow(2, this.consecutiveFastFailures - 3))
      if (now - this.lastSpawnAt < backoffMs) return
    }
    this.lastSpawnAt = now

    try {
      this.worker = new WcdbHostClient()
      this.hostGeneration++

      const child = this.worker
      child.on('message', (msg: any) => {
        const { id, result, error, type, payload } = msg

        if (type === 'monitor') {
          if (this.monitorListener) {
            this.monitorListener(payload.type, payload.json)
          }
          return
        }

        const p = this.pending.get(id)
        if (p) {
          this.pending.delete(id)
          if (p.timer) clearTimeout(p.timer)
          if (error) p.reject(new Error(error))
          else p.resolve(result)
        }
      })

      child.on('error', (err) => {
        // 宿主进程发生错误，需要 reject 所有 pending promises。
        // 构建阶段失败（如硬链接创建被拦截）：worker 指向已死实例，
        // 置 null 允许下次调用重建（否则永久“不可用”）。
        console.error('WCDB 宿主进程错误:', err)
        const errorMsg = err instanceof Error ? err.message : String(err)
        for (const [id, p] of this.pending) {
          if (p.timer) clearTimeout(p.timer)
          p.reject(new Error(`WCDB 宿主进程错误: ${errorMsg}`))
        }
        this.pending.clear()
        if (this.worker === child) this.worker = null
      })

      child.on('exit', (code) => {
        // 宿主进程退出，无论退出码都 reject 在途请求：
        // 退出码 0 也可能在请求尚未完成时发生（如被外部杀进程），
        // 挂着的请求若只靠 180s 超时兜底会长时间假死。
        const lifetimeMs = Date.now() - this.lastSpawnAt
        if (lifetimeMs < 10000) this.consecutiveFastFailures++
        else this.consecutiveFastFailures = 0
        if (code !== 0) {
          console.error('WCDB 宿主进程异常退出，退出码:', code)
        } else if (this.pending.size > 0) {
          this.consecutiveFastFailures = 0
        }
        const errorMsg = code !== 0
          ? '数据库服务意外退出。请安装 Microsoft Visual C++ 运行库，然后重启 Weport。'
          : 'WCDB 宿主进程已退出'
        for (const [id, p] of this.pending) {
          if (p.timer) clearTimeout(p.timer)
          p.reject(new Error(errorMsg))
        }
        this.pending.clear()
        // 重建宿主后旧进程的 exit 事件仍可能触发，只有仍指向它时才清引用
        if (this.worker === child) this.worker = null
      })

      // 如果已有路径配置，重新发送给新的宿主进程
      if (this.resourcesPath && this.userDataPath) {
        this.setPaths(this.resourcesPath, this.userDataPath)
      }
      this.setLogEnabled(this.logEnabled)
      if (this.monitorListener) {
        this.callWorker<{ success?: boolean }>('setMonitor').catch(() => { })
      }

    } catch (e) {
      // Failed to create worker
    }
  }

  /**
   * 发送消息到 WCDB 宿主进程并等待响应
   */
  private callWorker<T>(type: string, payload: any = {}, opts?: { timeoutMs?: number }): Promise<T> {
    // v1.3.5 锁定：所有数据库请求经过同一道检查（锁定的聊天与消息不出数据库层）。
    return guardWorkerCall(privacyLocks(), type, payload, (guarded) => this.callWorkerUnguarded<T>(type, guarded, opts))
  }

  private callWorkerUnguarded<T>(type: string, payload: any = {}, opts?: { timeoutMs?: number }): Promise<T> {
    if (this.maintenance) {
      if (!['close', 'cancelScannedOpen', 'closeMessageCursor'].includes(type)) {
        return Promise.reject(new Error('数据库正在恢复快照，请稍后重试'))
      }
      // Cleanup requests are safe to treat as complete when no host exists.
      // Do not start a WCDB process just to close a cursor during maintenance.
      if (!this.worker) return Promise.resolve({ success: true } as T)
    }
    if (!this.worker) this.initWorker()
    if (!this.worker) return Promise.reject(new Error('WCDB 宿主进程不可用'))

    return new Promise((resolve, reject) => {
      const id = ++this.messageId
      const timeoutMs = opts?.timeoutMs ?? Number(process.env.WEPORT_WCDB_TIMEOUT_MS || 180_000)
      const timer = setTimeout(() => {
        const p = this.pending.get(id)
        if (p) {
          // 宿主疑似卡死：清掉全部在途请求并重建宿主进程，而不是让后续
          // 调用继续打到同一具僵尸进程上（此前只能靠重启 Weport 恢复）
          const err = new Error(`WCDB 调用超时 (${type}, ${timeoutMs}ms)。宿主进程可能已卡死，已自动重建。`)
          this.recycleHost(err)
        }
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      const sent = this.worker!.postMessage({ id, type, payload })
      if (sent === false) {
        const p = this.pending.get(id)
        if (p) {
          this.pending.delete(id)
          if (p.timer) clearTimeout(p.timer)
          p.reject(new Error(`WCDB 通道已关闭 (${type})`))
        }
      }
    })
  }

  /** 强杀并重建宿主进程（超时/卡死兜底），所有在途请求一并失败 */
  private recycleHost(cause: Error): void {
    for (const [pid, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer)
      p.reject(cause)
    }
    this.pending.clear()
    const old = this.worker
    this.worker = null
    if (old) {
      try { old.killNow() } catch { /* noop */ }
    }
    this.initWorker()
  }

  /**
   * 设置资源路径（仅记录；宿主未启动时不立即拉起——initWorker 在下次
   * 真实调用时会重发 setPaths/setLogEnabled，启动即省掉整个宿主进程）
   */
  setPaths(resourcesPath: string, userDataPath: string): void {
    this.resourcesPath = resourcesPath
    this.userDataPath = userDataPath
    if (this.worker) {
      this.callWorker('setPaths', { resourcesPath, userDataPath }).catch(() => { })
    }
  }

  /**
   * 启用/禁用日志（仅记录；宿主未启动时不拉起，见 setPaths）
   */
  setLogEnabled(enabled: boolean): void {
    this.logEnabled = enabled
    if (this.worker) {
      this.callWorker('setLogEnabled', { enabled }).catch(() => { })
    }
  }

  /**
   * 设置数据库监控回调。返回宿主侧是否成功启动监控
   * （失败时调用方应重试，避免监控管道静默失效导致推送全部中断）。
   */
  setMonitor(callback: (type: string, json: string) => void): Promise<{ success: boolean }> {
    this.monitorListener = callback;
    return this.callWorker<{ success?: boolean }>('setMonitor')
      .then((result) => ({ success: result?.success === true }))
      .catch(() => ({ success: false }));
  }

  /**
   * 检查服务是否就绪
   */
  isReady(): boolean {
    return !!this.worker
  }

  // ==========================================
  // 代理方法 (Proxy Methods)
  // ==========================================

  /**
   * 测试数据库连接
   */
  async testConnection(accountDir: string, hexKey: string): Promise<{ success: boolean; error?: string; sessionCount?: number }> {
    return this.callWorker('testConnection', { accountDir, hexKey })
  }

  /**
   * 打开数据库
   * @param accountDir 账号目录的完整路径
   * @param hexKey 解密密钥
   */
  async open(accountDir: string, hexKey: string): Promise<boolean> {
    return this.callWorker('open', { accountDir, hexKey })
  }

  /** Connect through the disposable per-database key mirror (Windows scan path). */
  async openScanned(accountDir: string, keys: Array<{ id: string; keyHex: string }>): Promise<{
    success: boolean
    sourceFingerprint?: string
    error?: string
  }> {
    // Rekeying large message shards is disk-bound and may take longer than an ordinary
    // WCDB call. The work is performed in the isolated WCDB host process.
    return this.callWorker('openScanned', { accountDir, keys }, { timeoutMs: 30 * 60 * 1000 })
  }

  async cancelScannedOpen(): Promise<{ success: boolean }> {
    if (!this.worker) return { success: true }
    return this.callWorker('cancelScannedOpen')
  }

  async getLastInitError(): Promise<string | null> {
    if (!this.worker) return null
    return this.callWorker('getLastInitError')
  }

  /**
   * 关闭数据库连接
   */
  async close(): Promise<void> {
    if (!this.worker) return
    return this.callWorker('close')
  }

  /**
   * 同步强杀宿主进程（退出兜底路径使用）。
   */
  killHostNow(): void {
    try {
      this.worker?.killNow()
    } catch { /* noop */ }
    this.worker = null
  }

  /**
   * 关闭服务
   */
  async shutdown(): Promise<void> {
    // This request bypasses the host's operation queue so a long mirror build
    // can observe cancellation before close is queued behind it.
    if (this.worker) {
      try { await this.cancelScannedOpen() } catch { /* host may already be unavailable */ }
    }
    try { await this.close() } catch {}
    if (this.worker) {
      try { await this.worker.terminate() } catch {}
      this.worker = null
    }
  }
  async isConnected(): Promise<boolean> {
    if (!this.worker) return false
    return this.callWorker('isConnected')
  }

  /**
   * 获取会话列表
   */
  async getSessions(): Promise<{ success: boolean; sessions?: any[]; error?: string }> {
    return this.callWorker('getSessions')
  }

  async markAllSessionsRead(): Promise<{ success: boolean; error?: string }> {
    return this.callWorker('markAllSessionsRead')
  }

  /**
   * 获取消息列表
   */
  async getMessages(sessionId: string, limit: number, offset: number): Promise<{ success: boolean; messages?: any[]; error?: string }> {
    return this.callWorker('getMessages', { sessionId, limit, offset })
  }

  /**
   * 获取新消息（增量刷新）
   */
  async getNewMessages(sessionId: string, minTime: number, limit: number = 1000): Promise<{ success: boolean; messages?: any[]; error?: string }> {
    return this.callWorker('getNewMessages', { sessionId, minTime, limit })
  }

  /**
   * 获取消息总数
   */
  async getMessageCount(sessionId: string): Promise<{ success: boolean; count?: number; error?: string }> {
    return this.callWorker('getMessageCount', { sessionId })
  }

  /**
   * 根据 server_id 查询单条消息
   */
  async getMessageByServerId(sessionId: string, svrid: string): Promise<{ success: boolean; row?: any; error?: string }> {
    return this.callWorker('getMessageByServerId', { sessionId, svrid })
  }

  async getMessageCounts(sessionIds: string[]): Promise<{ success: boolean; counts?: Record<string, number>; error?: string }> {
    return this.callWorker('getMessageCounts', { sessionIds })
  }

  async getSessionMessageCounts(sessionIds: string[]): Promise<{ success: boolean; counts?: Record<string, number>; error?: string }> {
    return this.callWorker('getSessionMessageCounts', { sessionIds })
  }

  async getSessionMessageTypeStats(
    sessionId: string,
    beginTimestamp: number = 0,
    endTimestamp: number = 0
  ): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('getSessionMessageTypeStats', { sessionId, beginTimestamp, endTimestamp })
  }

  async getSessionMessageTypeStatsBatch(
    sessionIds: string[],
    options?: {
      beginTimestamp?: number
      endTimestamp?: number
      quickMode?: boolean
      includeGroupSenderCount?: boolean
    }
  ): Promise<{ success: boolean; data?: Record<string, any>; error?: string }> {
    return this.callWorker('getSessionMessageTypeStatsBatch', { sessionIds, options })
  }

  async getSessionMessageDateCounts(sessionId: string): Promise<{ success: boolean; counts?: Record<string, number>; error?: string }> {
    return this.callWorker('getSessionMessageDateCounts', { sessionId })
  }

  async getSessionMessageDateCountsBatch(sessionIds: string[]): Promise<{ success: boolean; data?: Record<string, Record<string, number>>; error?: string }> {
    return this.callWorker('getSessionMessageDateCountsBatch', { sessionIds })
  }

  async getMessagesByType(
    sessionId: string,
    localType: number,
    ascending = false,
    limit = 0,
    offset = 0
  ): Promise<{ success: boolean; rows?: any[]; error?: string }> {
    return this.callWorker('getMessagesByType', { sessionId, localType, ascending, limit, offset })
  }

  async getMediaStream(options?: {
    sessionId?: string
    mediaType?: 'image' | 'video' | 'all'
    beginTimestamp?: number
    endTimestamp?: number
    limit?: number
    offset?: number
  }): Promise<{
    success: boolean
    items?: Array<{
      sessionId: string
      sessionDisplayName?: string
      mediaType: 'image' | 'video'
      localId: number
      serverId?: string
      createTime: number
      localType: number
      senderUsername?: string
      isSend?: number | null
      imageMd5?: string
      imageDatName?: string
      videoMd5?: string
      content?: string
    }>
    hasMore?: boolean
    nextOffset?: number
    streamSource?: 'native' | 'pageCache' | 'inflight'
    pageCacheHit?: boolean
    inflightMerged?: boolean
    nativeLimit?: number
    nativeRows?: number
    elapsedMs?: number
    error?: string
  }> {
    return this.callWorker('getMediaStream', { options })
  }

  /**
   * 获取联系人昵称
   */
  async getDisplayNames(usernames: string[]): Promise<{ success: boolean; map?: Record<string, string>; error?: string }> {
    return this.callWorker('getDisplayNames', { usernames })
  }

  /**
   * 获取头像 URL
   */
  async getAvatarUrls(usernames: string[]): Promise<{ success: boolean; map?: Record<string, string>; error?: string }> {
    return this.callWorker('getAvatarUrls', { usernames })
  }

  /**
   * 获取群成员数量
   */
  async getGroupMemberCount(chatroomId: string): Promise<{ success: boolean; count?: number; error?: string }> {
    return this.callWorker('getGroupMemberCount', { chatroomId })
  }

  /**
   * 批量获取群成员数量
   */
  async getGroupMemberCounts(chatroomIds: string[]): Promise<{ success: boolean; map?: Record<string, number>; error?: string }> {
    return this.callWorker('getGroupMemberCounts', { chatroomIds })
  }

  /**
   * 获取群成员列表
   */
  async getGroupMembers(chatroomId: string): Promise<{ success: boolean; members?: any[]; error?: string }> {
    return this.callWorker('getGroupMembers', { chatroomId })
  }

  // 获取群成员群名片昵称
  async getGroupNicknames(chatroomId: string): Promise<{ success: boolean; nicknames?: Record<string, string>; error?: string }> {
    return this.callWorker('getGroupNicknames', { chatroomId })
  }

  /**
   * 获取消息表列表
   */
  async getMessageTables(sessionId: string): Promise<{ success: boolean; tables?: any[]; error?: string }> {
    return this.callWorker('getMessageTables', { sessionId })
  }

  /**
   * 获取消息表统计
   */
  async getMessageTableStats(sessionId: string): Promise<{ success: boolean; tables?: any[]; error?: string }> {
    return this.callWorker('getMessageTableStats', { sessionId })
  }

  async getMessageDates(sessionId: string): Promise<{ success: boolean; dates?: string[]; error?: string }> {
    return this.callWorker('getMessageDates', { sessionId })
  }

  /**
   * 获取消息元数据
   */
  async getMessageMeta(dbPath: string, tableName: string, limit: number, offset: number): Promise<{ success: boolean; rows?: any[]; error?: string }> {
    return this.callWorker('getMessageMeta', { dbPath, tableName, limit, offset })
  }

  async getMessageTableColumns(dbPath: string, tableName: string): Promise<{ success: boolean; columns?: string[]; error?: string }> {
    return this.callWorker('getMessageTableColumns', { dbPath, tableName })
  }

  async listTables(kind: string, dbPath: string = ''): Promise<{ success: boolean; tables?: string[]; error?: string }> {
    return this.callWorker('listTables', { kind, dbPath })
  }

  async getTableSchema(kind: string, dbPath: string, tableName: string): Promise<{ success: boolean; schema?: string; error?: string }> {
    return this.callWorker('getTableSchema', { kind, dbPath, tableName })
  }

  async exportTableSnapshot(kind: string, dbPath: string, tableName: string, outputPath: string): Promise<{ success: boolean; rows?: number; columns?: number; error?: string }> {
    return this.callWorker('exportTableSnapshot', { kind, dbPath, tableName, outputPath }, { timeoutMs: 600_000 })
  }

  async importTableSnapshot(kind: string, dbPath: string, tableName: string, inputPath: string): Promise<{ success: boolean; rows?: number; inserted?: number; ignored?: number; malformed?: number; columns?: number; error?: string }> {
    return this.callWorker('importTableSnapshot', { kind, dbPath, tableName, inputPath }, { timeoutMs: 600_000 })
  }

  async importTableSnapshotWithSchema(kind: string, dbPath: string, tableName: string, inputPath: string, createTableSql: string): Promise<{ success: boolean; rows?: number; inserted?: number; ignored?: number; malformed?: number; columns?: number; error?: string }> {
    return this.callWorker('importTableSnapshotWithSchema', { kind, dbPath, tableName, inputPath, createTableSql }, { timeoutMs: 600_000 })
  }

  async getMessageTableTimeRange(dbPath: string, tableName: string): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('getMessageTableTimeRange', { dbPath, tableName })
  }

  /**
   * 获取联系人详情
   */
  async getContact(username: string): Promise<{ success: boolean; contact?: any; error?: string }> {
    return this.callWorker('getContact', { username })
  }

  /**
   * 批量获取联系人 extra_buffer 状态（isFolded/isMuted）
   */
  async getContactStatus(usernames: string[]): Promise<{ success: boolean; map?: Record<string, { isFolded: boolean; isMuted: boolean }>; rawKeys?: string[]; error?: string }> {
    return this.callWorker('getContactStatus', { usernames })
  }

  async getContactTypeCounts(): Promise<{ success: boolean; counts?: { private: number; group: number; official: number; former_friend: number; blocked?: number }; error?: string }> {
    return this.callWorker('getContactTypeCounts')
  }

  async getContactsCompact(usernames: string[] = []): Promise<{ success: boolean; contacts?: any[]; error?: string }> {
    return this.callWorker('getContactsCompact', { usernames })
  }

  async getContactAliasMap(usernames: string[]): Promise<{ success: boolean; map?: Record<string, string>; error?: string }> {
    return this.callWorker('getContactAliasMap', { usernames })
  }

  async getContactFriendFlags(usernames: string[]): Promise<{ success: boolean; map?: Record<string, boolean>; error?: string }> {
    return this.callWorker('getContactFriendFlags', { usernames })
  }

  async getChatRoomExtBuffer(chatroomId: string): Promise<{ success: boolean; extBuffer?: string; error?: string }> {
    return this.callWorker('getChatRoomExtBuffer', { chatroomId })
  }

  /**
   * 获取聚合统计数据
   */
  async getAggregateStats(sessionIds: string[], beginTimestamp: number = 0, endTimestamp: number = 0): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('getAggregateStats', { sessionIds, beginTimestamp, endTimestamp })
  }

  /**
   * 获取可用年份
   */
  async getAvailableYears(sessionIds: string[]): Promise<{ success: boolean; data?: number[]; error?: string }> {
    return this.callWorker('getAvailableYears', { sessionIds })
  }

  /**
   * 获取年度报告统计
   */
  async getAnnualReportStats(sessionIds: string[], beginTimestamp: number = 0, endTimestamp: number = 0): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('getAnnualReportStats', { sessionIds, beginTimestamp, endTimestamp })
  }

  /**
   * 获取年度报告扩展数据
   */
  async getAnnualReportExtras(sessionIds: string[], beginTimestamp: number, endTimestamp: number, peakDayBegin: number, peakDayEnd: number): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('getAnnualReportExtras', { sessionIds, beginTimestamp, endTimestamp, peakDayBegin, peakDayEnd })
  }

  /**
   * 获取双人报告统计数据
   */
  async getDualReportStats(sessionId: string, beginTimestamp: number, endTimestamp: number): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('getDualReportStats', { sessionId, beginTimestamp, endTimestamp })
  }

  /**
   * 获取群聊统计
   */
  async getGroupStats(chatroomId: string, beginTimestamp: number = 0, endTimestamp: number = 0): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('getGroupStats', { chatroomId, beginTimestamp, endTimestamp })
  }

  async getMyFootprintStats(options: {
    beginTimestamp?: number
    endTimestamp?: number
    myWxid?: string
    privateSessionIds?: string[]
    groupSessionIds?: string[]
    mentionLimit?: number
    privateLimit?: number
    mentionMode?: 'text_at_me' | string
  }): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('getMyFootprintStats', { options })
  }

  /**
   * 打开消息游标
   */
  async openMessageCursor(sessionId: string, batchSize: number, ascending: boolean, beginTimestamp: number, endTimestamp: number): Promise<{ success: boolean; cursor?: number; error?: string; errorCode?: number }> {
    return this.callWorker('openMessageCursor', { sessionId, batchSize, ascending, beginTimestamp, endTimestamp })
  }

  /**
   * 获取下一批消息
   */
  async fetchMessageBatch(cursor: number, analyticsProjection?: 'activity' | 'words'): Promise<{ success: boolean; rows?: any[]; hasMore?: boolean; error?: string }> {
    return this.callWorker('fetchMessageBatch', { cursor, analyticsProjection })
  }

  /**
   * 关闭消息游标
   */
  async closeMessageCursor(cursor: number): Promise<{ success: boolean; error?: string }> {
    return this.callWorker('closeMessageCursor', { cursor })
  }

  /**
   * 执行 SQL 查询（仅主进程内部使用：fallback/diagnostic/低频兼容）
   */
  async execQuery(kind: string, path: string | null, sql: string, params: any[] = []): Promise<{ success: boolean; rows?: any[]; error?: string }> {
    return this.callWorker('execQuery', { kind, path, sql, params })
  }

  /**
   * 获取表情包 CDN URL
   */
  async getEmoticonCdnUrl(dbPath: string, md5: string): Promise<{ success: boolean; url?: string; error?: string }> {
    return this.callWorker('getEmoticonCdnUrl', { dbPath, md5 })
  }

  /**
   * 获取表情包释义
   */
  async getEmoticonCaption(dbPath: string, md5: string): Promise<{ success: boolean; caption?: string; error?: string }> {
    return this.callWorker('getEmoticonCaption', { dbPath, md5 })
  }

  /**
   * 获取表情包释义（严格数据服务接口）
   */
  async getEmoticonCaptionStrict(md5: string): Promise<{ success: boolean; caption?: string; error?: string }> {
    return this.callWorker('getEmoticonCaptionStrict', { md5 })
  }

  /**
   * 列出消息数据库
   */
  async listMessageDbs(): Promise<{ success: boolean; data?: string[]; error?: string }> {
    return this.callWorker('listMessageDbs')
  }

  /**
   * 列出媒体数据库
   */
  async listMediaDbs(): Promise<{ success: boolean; data?: string[]; error?: string }> {
    return this.callWorker('listMediaDbs')
  }

  /**
   * 根据 ID 获取消息
   */
  async getMessageById(sessionId: string, localId: number): Promise<{ success: boolean; message?: any; error?: string }> {
    return this.callWorker('getMessageById', { sessionId, localId })
  }

  async searchMessages(keyword: string, sessionId?: string, limit?: number, offset?: number, beginTimestamp?: number, endTimestamp?: number): Promise<{ success: boolean; messages?: any[]; error?: string }> {
    return this.callWorker('searchMessages', { keyword, sessionId, limit, offset, beginTimestamp, endTimestamp })
  }

  /**
   * 获取语音数据
   */
  async getVoiceData(sessionId: string, createTime: number, candidates: string[], localId: number = 0, svrId: string | number = 0): Promise<{ success: boolean; hex?: string; error?: string }> {
    return this.callWorker('getVoiceData', { sessionId, createTime, candidates, localId, svrId })
  }

  async getVoiceDataBatch(
    requests: Array<{ session_id: string; create_time: number; local_id?: number; svr_id?: string | number; candidates?: string[] }>
  ): Promise<{ success: boolean; rows?: Array<{ index: number; hex?: string }>; error?: string }> {
    return this.callWorker('getVoiceDataBatch', { requests })
  }

  async getMediaSchemaSummary(dbPath: string): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('getMediaSchemaSummary', { dbPath })
  }

  async getHeadImageBuffers(usernames: string[]): Promise<{ success: boolean; map?: Record<string, string>; error?: string }> {
    return this.callWorker('getHeadImageBuffers', { usernames })
  }

  async resolveImageHardlink(md5: string, accountDir?: string): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('resolveImageHardlink', { md5, accountDir })
  }

  async resolveImageHardlinkBatch(
    requests: Array<{ md5: string; accountDir?: string }>
  ): Promise<{ success: boolean; rows?: Array<{ index: number; md5: string; success: boolean; data?: any; error?: string }>; error?: string }> {
    return this.callWorker('resolveImageHardlinkBatch', { requests })
  }

  async resolveVideoHardlinkMd5(md5: string, dbPath?: string): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('resolveVideoHardlinkMd5', { md5, dbPath })
  }

  async resolveVideoHardlinkMd5Batch(
    requests: Array<{ md5: string; dbPath?: string }>
  ): Promise<{ success: boolean; rows?: Array<{ index: number; md5: string; success: boolean; data?: any; error?: string }>; error?: string }> {
    return this.callWorker('resolveVideoHardlinkMd5Batch', { requests })
  }

  /**
   * 获取朋友圈
   */
  async getSnsTimeline(limit: number, offset: number, usernames?: string[], keyword?: string, startTime?: number, endTime?: number): Promise<{ success: boolean; timeline?: any[]; error?: string }> {
    return this.callWorker('getSnsTimeline', { limit, offset, usernames, keyword, startTime, endTime })
  }

  /**
   * 获取朋友圈年度统计
   */
  async getSnsAnnualStats(beginTimestamp: number, endTimestamp: number): Promise<{ success: boolean; data?: any; error?: string }> {
    return this.callWorker('getSnsAnnualStats', { beginTimestamp, endTimestamp })
  }

  async getSnsUsernames(): Promise<{ success: boolean; usernames?: string[]; error?: string }> {
    return this.callWorker('getSnsUsernames')
  }

  async getSnsExportStats(myWxid?: string): Promise<{ success: boolean; data?: { totalPosts: number; totalFriends: number; myPosts: number | null }; error?: string }> {
    return this.callWorker('getSnsExportStats', { myWxid })
  }

  async checkMessageAntiRevokeTriggers(
    sessionIds: string[]
  ): Promise<{ success: boolean; rows?: Array<{ sessionId: string; success: boolean; installed?: boolean; error?: string }>; error?: string }> {
    return this.callWorker('checkMessageAntiRevokeTriggers', { sessionIds })
  }

  async installMessageAntiRevokeTriggers(
    sessionIds: string[]
  ): Promise<{ success: boolean; rows?: Array<{ sessionId: string; success: boolean; alreadyInstalled?: boolean; error?: string }>; error?: string }> {
    return this.callWorker('installMessageAntiRevokeTriggers', { sessionIds })
  }

  async uninstallMessageAntiRevokeTriggers(
    sessionIds: string[]
  ): Promise<{ success: boolean; rows?: Array<{ sessionId: string; success: boolean; error?: string }>; error?: string }> {
    return this.callWorker('uninstallMessageAntiRevokeTriggers', { sessionIds })
  }

  /** v1.3.7 soft block: message triggers + vault + SessionTable guards. */
  async applySoftBlock(
    request: import('./softBlockSql').SoftBlockApplyRequest
  ): Promise<import('./softBlockSql').SoftBlockApplyResult> {
    return this.callWorker('applySoftBlock', request)
  }

  async inspectSoftBlocks(
    request: import('./softBlockSql').SoftBlockInspectRequest
  ): Promise<import('./softBlockSql').SoftBlockInspectResult> {
    return this.callWorker('inspectSoftBlocks', request)
  }

  async readSoftBlockMessages(
    request: import('./softBlockSql').SoftBlockReadRequest
  ): Promise<import('./softBlockSql').SoftBlockReadResult> {
    return this.callWorker('readSoftBlockMessages', request)
  }

  async removeSoftBlock(
    request: import('./softBlockSql').SoftBlockRemoveRequest
  ): Promise<import('./softBlockSql').SoftBlockRemoveResult> {
    return this.callWorker('removeSoftBlock', request)
  }

  /**
   * 安装朋友圈删除拦截
   */
  async installSnsBlockDeleteTrigger(): Promise<{ success: boolean; alreadyInstalled?: boolean; error?: string }> {
    return this.callWorker('installSnsBlockDeleteTrigger')
  }

  /**
   * 卸载朋友圈删除拦截
   */
  async uninstallSnsBlockDeleteTrigger(): Promise<{ success: boolean; error?: string }> {
    return this.callWorker('uninstallSnsBlockDeleteTrigger')
  }

  /**
   * 查询朋友圈删除拦截是否已安装
   */
  async checkSnsBlockDeleteTrigger(): Promise<{ success: boolean; installed?: boolean; error?: string }> {
    return this.callWorker('checkSnsBlockDeleteTrigger')
  }

  /**
   * 从数据库直接删除朋友圈记录
   */
  async deleteSnsPost(postId: string): Promise<{ success: boolean; error?: string }> {
    return this.callWorker('deleteSnsPost', { postId })
  }

  /**
   * 获取数据服务内部日志
   */
  async getLogs(): Promise<{ success: boolean; logs?: string[]; error?: string }> {
    return this.callWorker('getLogs')
  }

  /**
   * 验证 Windows Hello
   */
  async verifyUser(message: string, hwnd?: string): Promise<{ success: boolean; error?: string }> {
    return this.callWorker('verifyUser', { message, hwnd })
  }

  /**
   * 修改消息内容
   */
  async updateMessage(sessionId: string, localId: number, createTime: number, newContent: string): Promise<{ success: boolean; error?: string }> {
    return this.callWorker('updateMessage', { sessionId, localId, createTime, newContent })
  }

  /**
   * 删除消息
   */
  async deleteMessage(sessionId: string, localId: number, createTime: number, dbPathHint?: string): Promise<{ success: boolean; error?: string }> {
    return this.callWorker('deleteMessage', { sessionId, localId, createTime, dbPathHint })
  }

  /**
   * 数据收集：初始化
   */
  async cloudInit(intervalSeconds: number): Promise<{ success: boolean; error?: string }> {
    return this.callWorker('cloudInit', { intervalSeconds })
  }

  /**
   * 数据收集：上报数据
   */
  async cloudReport(statsJson: string): Promise<{ success: boolean; error?: string }> {
    return this.callWorker('cloudReport', { statsJson })
  }

  /**
   * 数据收集：停止
   */
  cloudStop(): Promise<{ success: boolean; error?: string }> {
    return this.callWorker('cloudStop', {})
  }



}

export const wcdbService = new WcdbService()
