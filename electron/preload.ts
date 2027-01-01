import { contextBridge, ipcRenderer } from 'electron'
import type { ExportRequest } from './services/export/types'

// 事件订阅统一模式：返回"只移除本回调"的退订函数。
// 用 removeAllListeners 会把同频道的其他订阅者（多组件）一并清掉。
// 注意：contextBridge 代理的函数 .length 恒为 0，绝不能靠形参个数判断签名。
// 兼容两种回调签名：(payload) 与 (event, payload) —— 同时传 (payload, payload)：
// 1 参回调取第一个参数，2 参回调（如通知弹窗 handleShow(_event, data)）取第二个。
function subscribe(channel: string, callback: (...args: any[]) => void): () => void {
  const listener = (_: unknown, ...args: any[]) => {
    const payload = args[0]
    callback(payload, payload)
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

// 暴露给渲染进程的 API（Weport 精简版，模式与 WeFlow preload 一致）
contextBridge.exposeInMainWorld('electronAPI', {
  storage: {
    status: () => ipcRenderer.invoke('storage:status'),
    usage: (kind: string) => ipcRenderer.invoke('storage:usage', kind),
    prepare: (kind: string) => ipcRenderer.invoke('storage:prepare', kind),
    discard: () => ipcRenderer.invoke('storage:discard'),
    discardCleanup: () => ipcRenderer.invoke('storage:discardCleanup'),
    cleanup: (side: 'original' | 'prepared') => ipcRenderer.invoke('storage:cleanup', side),
    clearDerived: (kind: 'search-index' | 'model-cache') => ipcRenderer.invoke('storage:clearDerived', kind),
    open: (kind: string) => ipcRenderer.invoke('storage:open', kind),
    restart: () => ipcRenderer.invoke('storage:restart'),
  },
  dataAccess: {
    currentAccount: () => ipcRenderer.invoke('data-access:currentAccount'),
    list: () => ipcRenderer.invoke('data-access:list'),
    create: (scope: unknown) => ipcRenderer.invoke('data-access:create', scope),
    revoke: (id: string) => ipcRenderer.invoke('data-access:revoke', id),
  },
  archive: {
    status: () => ipcRenderer.invoke('archive:status'),
    chooseDirectory: () => ipcRenderer.invoke('archive:chooseDirectory'),
    preflight: (request: unknown) => ipcRenderer.invoke('archive:preflight', request),
    create: (request: unknown, retryId?: string) => ipcRenderer.invoke('archive:create', request, retryId),
    cancel: () => ipcRenderer.invoke('archive:cancel'),
    import: (root: string) => ipcRenderer.invoke('archive:import', root),
    open: (id: string) => ipcRenderer.invoke('archive:open', id),
    page: (id: string, sessionId: string, offset = 0, limit = 80, query = '') => ipcRenderer.invoke('archive:page', id, sessionId, offset, limit, query),
    media: (id: string, sessionId: string, identity: string) => ipcRenderer.invoke('archive:media', id, sessionId, identity),
    evidence: (id: string, sessionId: string, identity: string) => ipcRenderer.invoke('archive:evidence', id, sessionId, identity),
    bookmark: (id: string, sessionId: string, identity: string, note: string, remove = false) => ipcRenderer.invoke('archive:bookmark', id, sessionId, identity, note, remove),
    restore: (id: string, destination: string) => ipcRenderer.invoke('archive:restore', id, destination),
    saveSchedule: (value: unknown) => ipcRenderer.invoke('archive:saveSchedule', value),
    removeSchedule: (id: string) => ipcRenderer.invoke('archive:removeSchedule', id),
  },
  // Bug reports are drafted locally. Images cross IPC only as opaque picker tokens.
  bugReport: {
    chooseImages: () => ipcRenderer.invoke('bug-report:choose-images'),
    removeImage: (imageId: string) => ipcRenderer.invoke('bug-report:remove-image', imageId),
    clearImages: () => ipcRenderer.invoke('bug-report:clear-images'),
    copyImage: (imageId: string) => ipcRenderer.invoke('bug-report:copy-image', imageId),
    copyDraftText: (payload: { body: string; includeEnvironment: boolean }) =>
      ipcRenderer.invoke('bug-report:copy-draft-text', payload),
    openIssue: (payload: { title: string; body: string; includeEnvironment: boolean }) =>
      ipcRenderer.invoke('bug-report:open-issue', payload),
  },

  // 配置
  config: {
    get: (key: string) => ipcRenderer.invoke('config:get', key),
    set: (key: string, value: any) => ipcRenderer.invoke('config:set', key, value),
    clear: () => ipcRenderer.invoke('config:clear'),
    updateWxidEntry: (wxid: string, patch: Record<string, unknown>) => ipcRenderer.invoke('config:updateWxidEntry', wxid, patch),
    resetAccountConnection: (wxid: string) => ipcRenderer.invoke('config:resetAccountConnection', wxid)
  },

  // 通知
  notification: {
    show: (data: any) => ipcRenderer.invoke('notification:show', data),
    close: () => ipcRenderer.invoke('notification:close'),
    click: (payload: any) => ipcRenderer.send('notification-clicked', payload),
    ready: () => ipcRenderer.send('notification:ready'),
    /**
     * 上报卡片尺寸 + 滑动信息。
     *
     * `settled` = 入场动画是否已落定：false 时主进程会把窗口按 `room` 往滑动方向
     * 多留一段（那段在屏幕外，卡片才有地方从屏幕外滑进来），true 时收回成卡片大小
     * —— 屏幕上多出来的每个像素都会拦截桌面点击。
     */
    resize: (width: number, height: number, options?: { slideFrom?: string; room?: number; settled?: boolean }) =>
      ipcRenderer.send('notification:resize', { width, height, ...(options || {}) }),
    glassRect: (payload: any) => ipcRenderer.send('notification:glassRect', payload),
    glassHide: () => ipcRenderer.send('notification:glassHide'),
    showTest: () => ipcRenderer.invoke('notification:showTest'),
    /**
     * 退场前的准备：请主进程按滑动方向把窗口重新放开一段。
     *
     * 必须等它落地再让卡片开始滑 —— 窗口不放开，卡片滑向屏幕外的那一半会被窗口
     * 边界裁掉（看起来是"退场一顿"。见 NotificationToast.dismiss 的顺序）。
     */
    prepareExit: () => ipcRenderer.invoke('notification:prepare-exit'),
    getMuteReport: () => ipcRenderer.invoke('notification:getMuteReport'),
    onLuma: (callback: (bands: any) => void) => subscribe('notification:luma', callback),
    // 主进程的定帧折射：弹窗可见期间持续推新的桌面帧（约 3fps，按实测帧成本自适应）
    onBackdrop: (callback: (frame: any) => void) => subscribe('notification:backdrop', callback),
    // 渲染层的 WGC 视频流已接管折射，主进程可以停掉抓帧
    setGlassMode: (mode: string) => ipcRenderer.send('notification:glassMode', { mode }),
    /** 上报 WGC 采集尝试的结果：`ok:false` = 这台机器上采集流起不来，后续跳过尝试 */
    reportDesktopStream: (ok: boolean) => ipcRenderer.send('notification:desktopStream', { ok }),
    onShow: (callback: (event: any, data: any) => void) => subscribe('notification:show', callback),
    /** 窗口真正显示出来了（主进程在 showInactive 之后发）：入场动画的起跑信号。 */
    onShown: (callback: (event: any, data: any) => void) => subscribe('notification:shown', callback),
    /** 窗口收回后主进程下发的**新窗口几何**（主题采样按它把取样点挪出窗口）。 */
    onGeometry: (callback: (event: any, data: any) => void) => subscribe('notification:geometry', callback),

  },

  // 对话框
  dialog: {
    openDirectory: (options?: any) => ipcRenderer.invoke('dialog:openDirectory', options),
    openFile: (options?: any) => ipcRenderer.invoke('dialog:openFile', options)
  },

  // 外壳
  shell: {
    openPath: (path: string) => ipcRenderer.invoke('shell:openPath', path),
    openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url)
  },

  // 应用
  app: {
    getVersion: () => ipcRenderer.invoke('app:getVersion'),
    getLaunchAtStartupStatus: () => ipcRenderer.invoke('app:getLaunchAtStartupStatus'),
    setLaunchAtStartup: (enabled: boolean) => ipcRenderer.invoke('app:setLaunchAtStartup', enabled),
    checkForUpdates: () => ipcRenderer.invoke('app:checkForUpdates'),
    getChangelog: () => ipcRenderer.invoke('app:getChangelog'),
    /** 背景平均亮度（0-1），用于「明暗跟随背景」；拿不到时 luminance 为 null */
    backgroundLuminance: (path: string) => ipcRenderer.invoke('appearance:backgroundLuminance', path),
    downloadAndInstall: () => ipcRenderer.invoke('app:downloadAndInstall'),
    ignoreUpdate: (version: string) => ipcRenderer.invoke('app:ignoreUpdate', version),
    onDownloadProgress: (callback: (progress: any) => void) => subscribe('app:downloadProgress', callback),
    onUpdateDownloaded: (callback: () => void) => subscribe('app:updateDownloaded', callback),
    onUpdateAvailable: (callback: (info: { version: string; releaseNotes: string; forced?: boolean; reason?: string | null; url?: string | null; hasUpdate?: boolean; allowReadOnly?: boolean }) => void) => subscribe('app:updateAvailable', callback)
  },

  // 数据备份（v0.9.4）
  backup: {
    create: (payload: { outputPath: string; options?: { includeImages?: boolean; includeVideos?: boolean; includeFiles?: boolean } }) =>
      ipcRenderer.invoke('backup:create', payload),
    inspect: (archivePath: string) => ipcRenderer.invoke('backup:inspect', { archivePath }),
    restore: (archivePath: string) => ipcRenderer.invoke('backup:restore', { archivePath })
  },

  // 本地 HTTP API（v0.9.4）
  http: {
    start: () => ipcRenderer.invoke('http:start'),
    stop: () => ipcRenderer.invoke('http:stop'),
    getStatus: () => ipcRenderer.invoke('http:getStatus')
  },

  // MCP 服务（v0.9.5）。客户端配置整段由主进程拼好，token 不必进入渲染进程。
  mcp: {
    getStatus: () => ipcRenderer.invoke('mcp:getStatus'),
    getClientConfig: () => ipcRenderer.invoke('mcp:getClientConfig')
  },

  // Windows Hello（v0.9.4 认证能力）
  auth: {
    verifyHello: (message?: string) => ipcRenderer.invoke('auth:verifyHello', message)
  },

  // 数据库路径
  dbPath: {
    autoDetect: () => ipcRenderer.invoke('dbpath:autoDetect'),
    scanWxids: (rootPath: string) => ipcRenderer.invoke('dbpath:scanWxids', rootPath),
    getDefault: () => ipcRenderer.invoke('dbpath:getDefault')
  },

  // 密钥
  key: {
    autoGetDbKey: () => ipcRenderer.invoke('key:autoGetDbKey'),
    /** 取消正在跑的密钥获取（扫描是分块+可中断的，取消后已取到的密钥仍会返回）。 */
    cancelDbKeyAcquire: () => ipcRenderer.invoke('key:cancelDbKeyAcquire'),
    onDbKeyStatus: (callback: (payload: { message: string; level: number }) => void) => subscribe('key:dbKeyStatus', callback),
    autoGetImageKey: (manualDir?: string, wxid?: string) => ipcRenderer.invoke('key:autoGetImageKey', manualDir, wxid),
    scanImageKeyFromMemory: (userDir: string) => ipcRenderer.invoke('key:scanImageKeyFromMemory', userDir),
    onImageKeyStatus: (callback: (payload: { message: string }) => void) => subscribe('key:imageKeyStatus', callback)
  },

  // WCDB
  wcdb: {
    testConnection: (dbPath: string, hexKey: string, wxid: string) =>
      ipcRenderer.invoke('wcdb:testConnection', dbPath, hexKey, wxid)
  },

  // 聊天
  chat: {
    onConnectionChanged: (callback: (event: any, data: { readOnlySnapshot: boolean }) => void) => subscribe('chat:connectionChanged', callback),
    connect: () => ipcRenderer.invoke('chat:connect'),
    close: () => ipcRenderer.invoke('chat:close'),
    getSessions: () => ipcRenderer.invoke('chat:getSessions'),
    markAllSessionsRead: () => ipcRenderer.invoke('chat:markAllSessionsRead'),
    getContactAvatar: (username: string, chatroomId?: string) =>
      ipcRenderer.invoke('chat:getContactAvatar', username, chatroomId),
    enrichSessionsContactInfo: (usernames: string[], options?: any) =>
      ipcRenderer.invoke('chat:enrichSessionsContactInfo', usernames, options),
    getSessionStatuses: (usernames: string[]) => ipcRenderer.invoke('chat:getSessionStatuses', usernames),
    onHeldChanged: (callback: () => void) => subscribe('chat:heldChanged', callback),
    getHeldMessages: (sessionId: string, startTime: number, endTime: number, offset: number) =>
      ipcRenderer.invoke('chat:getHeldMessages', sessionId, startTime, endTime, offset),
    getNewMessages: (sessionId: string, minTime: number, limit?: number) =>
      ipcRenderer.invoke('chat:getNewMessages', sessionId, minTime, limit),
    /**
     * v1.2 §3 阅读器用的真实分页：`offset` 是**原始行偏移**（不是消息条数），
     * `offset = 0` 是最近的一窗，页内按时间升序。返回值同时带 `nextOffset`。
     */
    getMessages: (sessionId: string, offset?: number, limit?: number, startTime?: number, endTime?: number, ascending?: boolean, cursor?: { saved: number; skip: number }) =>
      ipcRenderer.invoke('chat:getMessages', sessionId, offset, limit, startTime, endTime, ascending, cursor),
    getSessionMessageCounts: (sessionIds: string[], options?: { preferHintCache?: boolean }) =>
      ipcRenderer.invoke('chat:getSessionMessageCounts', sessionIds, options),
    getMessageDates: (sessionId: string) => ipcRenderer.invoke('chat:getMessageDates', sessionId),
    getMessageByIdentity: (identity: { sessionId: string; localId: string | number; ts: number; db?: string; table?: string; idKind?: 'local' | 'server' }) =>
      ipcRenderer.invoke('chat:getMessageByIdentity', identity),
    // 单行签名：桥接生成器从上到下扫描 `ipcRenderer.invoke(`，参数表跨太多行会超出它的前瞻窗口
    searchMessages: (keyword: string, sessionId?: string, limit?: number, offset?: number, beginTimestamp?: number, endTimestamp?: number) =>
      ipcRenderer.invoke('chat:searchMessages', keyword, sessionId, limit, offset, beginTimestamp, endTimestamp),
    getVideoData: (identity: { sessionId: string; localId: string | number; ts: number; db?: string; table?: string; idKind?: string }) => ipcRenderer.invoke('chat:getVideoData', identity),
    getMessageReferences: (identity: { sessionId: string; localId: string | number; ts: number; db?: string; table?: string; idKind?: 'local' | 'server' }, options?: { offset?: number; limit?: number; force?: boolean }) => ipcRenderer.invoke('chat:getMessageReferences', identity, options),
    getImageDataByIdentity: (identity: { sessionId: string; localId: string | number; ts: number; db?: string; table?: string; idKind?: string }, options?: { excludeThumbnail?: boolean }) => ipcRenderer.invoke('chat:getImageDataByIdentity', identity, options),
    getFileData: (identity: { sessionId: string; localId: string | number; ts: number; db?: string; table?: string; idKind?: string }) => ipcRenderer.invoke('chat:getFileData', identity),
    getImageData: (sessionId: string, msgId: string, options?: { excludeThumbnail?: boolean }) =>
      ipcRenderer.invoke('chat:getImageData', sessionId, msgId, options),
    getVoiceData: (sessionId: string, msgId: string, createTime?: number, serverId?: string | number, senderWxid?: string) =>
      ipcRenderer.invoke('chat:getVoiceData', sessionId, msgId, createTime, serverId, senderWxid),
    getAntiRevokeSessions: () => ipcRenderer.invoke('chat:getAntiRevokeSessions'),
    checkAntiRevokeTriggers: (sessionIds: string[]) => ipcRenderer.invoke('chat:checkAntiRevokeTriggers', sessionIds),
    installAntiRevokeTriggers: (sessionIds: string[]) => ipcRenderer.invoke('chat:installAntiRevokeTriggers', sessionIds),
    uninstallAntiRevokeTriggers: (sessionIds: string[]) => ipcRenderer.invoke('chat:uninstallAntiRevokeTriggers', sessionIds),
    onAntiRevokeAutoInstalled: (callback: (sessionIds: string[]) => void) => subscribe('chat:antiRevokeAutoInstalled', callback)
  },

  // 软屏蔽（v1.3.7 原型）
  softBlock: {
    getState: () => ipcRenderer.invoke('softblock:getState'),
    messages: (offset: number, limit: number, targetUsername?: string, scope?: 'all' | 'private' | 'group') =>
      ipcRenderer.invoke('softblock:messages', offset, limit, targetUsername, scope),
    enable: (targetUsername: string, displayName?: string) =>
      ipcRenderer.invoke('softblock:enable', targetUsername, displayName),
    disable: (targetUsername: string) => ipcRenderer.invoke('softblock:disable', targetUsername)
  },

  // 导出
  export: {
    exportSessions: (outputRoot: string, options?: ExportRequest) =>
      ipcRenderer.invoke('export:exportSessions', outputRoot, options),
    cancelTask: (taskId: string) => ipcRenderer.invoke('export:cancelTask', taskId),
    getExportLog: (outputRoot: string) => ipcRenderer.invoke('export:getExportLog', outputRoot),
    // v1.2 §10.2 ②：导出正确性自检报告（`<格式目录>/integrity-report.json`）。
    integrityReport: (outputRoot: string) => ipcRenderer.invoke('export:integrityReport', outputRoot),
    runIntegrityCheck: (outputRoot: string) => ipcRenderer.invoke('export:runIntegrityCheck', outputRoot),
    listLibrary: (outputRoot: string) => ipcRenderer.invoke('export:listLibrary', outputRoot),
    clearLibrary: (outputRoot: string, items: string[]) => ipcRenderer.invoke('export:clearLibrary', outputRoot, items),
    onProgress: (callback: (payload: any) => void) => subscribe('export:progress', callback)
  },

  // 朋友圈（v0.9）
  sns: {
    getTimeline: (limit: number, offset: number, usernames?: string[], keyword?: string, startTime?: number, endTime?: number) =>
      ipcRenderer.invoke('sns:getTimeline', limit, offset, usernames, keyword, startTime, endTime),
    getSnsUsernames: () => ipcRenderer.invoke('sns:getSnsUsernames'),
    getUserPostCounts: (options?: { preferCache?: boolean; forceRefresh?: boolean }) =>
      ipcRenderer.invoke('sns:getUserPostCounts', options),
    getExportStats: (options?: { allowTimelineFallback?: boolean; preferCache?: boolean; forceRefresh?: boolean }) =>
      ipcRenderer.invoke('sns:getExportStats', options),
    getExportStatsFast: () => ipcRenderer.invoke('sns:getExportStatsFast'),
    getUserPostStats: (username: string) => ipcRenderer.invoke('sns:getUserPostStats', username),
    debugResource: (url: string) => ipcRenderer.invoke('sns:debugResource', url),
    proxyImage: (payload: string | { url: string; key?: string | number; skipFailedCache?: boolean }) =>
      ipcRenderer.invoke('sns:proxyImage', payload),
    warmupTimeline: () => ipcRenderer.invoke('sns:warmupTimeline'),
    peekNewestTimeline: () => ipcRenderer.invoke('sns:peekNewestTimeline'),
    downloadImage: (payload: { url: string; key?: string | number }) =>
      ipcRenderer.invoke('sns:downloadImage', payload),
    exportTimeline: (options: any) => ipcRenderer.invoke('sns:exportTimeline', options),
    countImages: (scope: any) => ipcRenderer.invoke('sns:countImages', scope),
    exportImages: (options: any) => ipcRenderer.invoke('sns:exportImages', options),
    selectExportDir: () => ipcRenderer.invoke('sns:selectExportDir'),
    getProtectionState: (accountId?: string) => ipcRenderer.invoke('sns:getProtectionState', accountId),
    installBlockDeleteTrigger: (accountId?: string) => ipcRenderer.invoke('sns:installBlockDeleteTrigger', accountId),
    uninstallBlockDeleteTrigger: (accountId?: string) => ipcRenderer.invoke('sns:uninstallBlockDeleteTrigger', accountId),
    checkBlockDeleteTrigger: () => ipcRenderer.invoke('sns:checkBlockDeleteTrigger'),
    deleteSnsPost: (postId: string) => ipcRenderer.invoke('sns:deleteSnsPost', postId),
    downloadEmoji: (params: { url: string; encryptUrl?: string; aesKey?: string }) =>
      ipcRenderer.invoke('sns:downloadEmoji', params),
    getCacheMigrationStatus: () => ipcRenderer.invoke('sns:getCacheMigrationStatus'),
    startCacheMigration: () => ipcRenderer.invoke('sns:startCacheMigration'),
    onExportProgress: (callback: (payload: any) => void) => subscribe('sns:exportProgress', callback),
    onCacheMigrationProgress: (callback: (payload: any) => void) => subscribe('sns:cacheMigrationProgress', callback)
  },

  // 全局分析（v0.9）
  analytics: {
    getOverallStatistics: (force?: boolean) => ipcRenderer.invoke('analytics:getOverallStatistics', force),
    getContactRankings: (limit?: number, beginTimestamp?: number, endTimestamp?: number, options?: { includeGroupChats?: boolean }) =>
      ipcRenderer.invoke('analytics:getContactRankings', limit, beginTimestamp, endTimestamp, options),
    getTimeDistribution: (force?: boolean) => ipcRenderer.invoke('analytics:getTimeDistribution', force),
    getSelfSentDailyDistribution: (beginTimestamp?: number, endTimestamp?: number, force?: boolean) =>
      ipcRenderer.invoke('analytics:getSelfSentDailyDistribution', beginTimestamp, endTimestamp, force),
    getExcludedUsernames: () => ipcRenderer.invoke('analytics:getExcludedUsernames'),
    setExcludedUsernames: (usernames: string[]) => ipcRenderer.invoke('analytics:setExcludedUsernames', usernames),
    getExcludeCandidates: (options?: { includeGroupChats?: boolean }) => ipcRenderer.invoke('analytics:getExcludeCandidates', options),
    getDailyActivity: (force?: boolean) => ipcRenderer.invoke('analytics:getDailyActivity', force),
    getWordFrequency: (limit?: number, force?: boolean) => ipcRenderer.invoke('analytics:getWordFrequency', limit, force),
    clearCache: () => ipcRenderer.invoke('cache:clearAnalytics')
  },

  // 群聊分析（v0.9）
  groupAnalytics: {
    getGroupChats: () => ipcRenderer.invoke('groupAnalytics:getGroupChats'),
    getGroupMembers: (chatroomId: string) => ipcRenderer.invoke('groupAnalytics:getGroupMembers', chatroomId),
    getGroupMembersPanelData: (chatroomId: string, options?: { forceRefresh?: boolean; includeMessageCounts?: boolean } | boolean) =>
      ipcRenderer.invoke('groupAnalytics:getGroupMembersPanelData', chatroomId, options),
    getGroupMessageRanking: (chatroomId: string, limit?: number, startTime?: number, endTime?: number) =>
      ipcRenderer.invoke('groupAnalytics:getGroupMessageRanking', chatroomId, limit, startTime, endTime),
    getGroupActiveHours: (chatroomId: string, startTime?: number, endTime?: number) =>
      ipcRenderer.invoke('groupAnalytics:getGroupActiveHours', chatroomId, startTime, endTime),
    getGroupMediaStats: (chatroomId: string, startTime?: number, endTime?: number) =>
      ipcRenderer.invoke('groupAnalytics:getGroupMediaStats', chatroomId, startTime, endTime),
    getGroupActivityHeatmap: (chatroomId: string, startTime?: number, endTime?: number) =>
      ipcRenderer.invoke('groupAnalytics:getGroupActivityHeatmap', chatroomId, startTime, endTime),
    getGroupMemberAnalytics: (chatroomId: string, memberUsername: string, startTime?: number, endTime?: number) =>
      ipcRenderer.invoke('groupAnalytics:getGroupMemberAnalytics', chatroomId, memberUsername, startTime, endTime),
    getGroupMemberMessages: (chatroomId: string, memberUsername: string, options?: { startTime?: number; endTime?: number; limit?: number; cursor?: number }) =>
      ipcRenderer.invoke('groupAnalytics:getGroupMemberMessages', chatroomId, memberUsername, options),
    exportGroupMembers: (chatroomId: string, outputPath: string) =>
      ipcRenderer.invoke('groupAnalytics:exportGroupMembers', chatroomId, outputPath),
    exportGroupMemberMessages: (chatroomId: string, memberUsername: string, outputPath: string, startTime?: number, endTime?: number) =>
      ipcRenderer.invoke('groupAnalytics:exportGroupMemberMessages', chatroomId, memberUsername, outputPath, startTime, endTime)
  },

  // 年度报告（v0.9）
  annualReport: {
    getAvailableYears: () => ipcRenderer.invoke('annualReport:getAvailableYears'),
    startAvailableYearsLoad: () => ipcRenderer.invoke('annualReport:startAvailableYearsLoad'),
    cancelAvailableYearsLoad: (taskId: string) => ipcRenderer.invoke('annualReport:cancelAvailableYearsLoad', taskId),
    generateReport: (year: number) => ipcRenderer.invoke('annualReport:generateReport', year),
    exportImages: (payload: { baseDir: string; folderName: string; images: Array<{ name: string; dataUrl: string }> }) =>
      ipcRenderer.invoke('annualReport:exportImages', payload),
    captureCurrentWindow: () => ipcRenderer.invoke('annualReport:captureCurrentWindow'),
    onProgress: (callback: (payload: any) => void) => subscribe('annualReport:progress', callback),
    onAvailableYearsProgress: (callback: (payload: any) => void) => subscribe('annualReport:availableYearsProgress', callback)
  },

  // 双人报告（v0.9.4 新增：与好友的年度对话分析）
  dualReport: {
    generateReport: (friendUsername: string, year: number) => ipcRenderer.invoke('dualReport:generateReport', { friendUsername, year }),
    onProgress: (callback: (payload: any) => void) => subscribe('dualReport:progress', callback)
  },

  // 决策模式（v1.3.6 实验功能）
  decision: {
    status: () => ipcRenderer.invoke('decision:status'),
    configure: (settings: import('./services/decision/decisionCredentials').DecisionSettings) => ipcRenderer.invoke('decision:configure', settings),
    list: () => ipcRenderer.invoke('decision:list'),
    get: (id: string) => ipcRenderer.invoke('decision:get', id),
    start: (spec: any) => ipcRenderer.invoke('decision:start', spec),
    cancel: () => ipcRenderer.invoke('decision:cancel'),
    delete: (id: string) => ipcRenderer.invoke('decision:delete', id),
    export: (id: string, minScore: number) => ipcRenderer.invoke('decision:export', id, minScore),
  },

  // WeportAI（v0.8 聊天历史分析助手）
  ai: {
    getSetup: () => ipcRenderer.invoke('ai:getSetup'),
    listProviders: () => ipcRenderer.invoke('ai:listProviders'),
    fetchModels: (input: any) => ipcRenderer.invoke('ai:fetchModels', input),
    saveProfile: (input: any) => ipcRenderer.invoke('ai:saveProfile', input),
    activateProfile: (id: string) => ipcRenderer.invoke('ai:activateProfile', id),
    deleteProfile: (id: string) => ipcRenderer.invoke('ai:deleteProfile', id),
    getConsumerAssignments: () => ipcRenderer.invoke('ai:getConsumerAssignments'),
    assignConsumer: (consumer: string, profileId: string) => ipcRenderer.invoke('ai:assignConsumer', consumer, profileId),
    testProfile: (input: any) => ipcRenderer.invoke('ai:testProfile', input),
    setSetup: (patch: any) => ipcRenderer.invoke('ai:setSetup', patch),
    restoreMissing: () => ipcRenderer.invoke('ai:restoreMissing'),
    exportChat: (id: string) => ipcRenderer.invoke('ai:exportChat', id),
    listChats: () => ipcRenderer.invoke('ai:listChats'),
    createChat: (title?: string, options?: { memoryEnabled?: boolean }) => ipcRenderer.invoke('ai:createChat', title, options),
    renameChat: (chatId: string, title: string) => ipcRenderer.invoke('ai:renameChat', chatId, title),
    reorderChats: (orderedIds: string[]) => ipcRenderer.invoke('ai:reorderChats', orderedIds),
    deleteChat: (chatId: string) => ipcRenderer.invoke('ai:deleteChat', chatId),
    getChat: (chatId: string) => ipcRenderer.invoke('ai:getChat', chatId),
    compactChat: (chatId: string) => ipcRenderer.invoke('ai:compactChat', chatId),
    listNotes: (chatId: string) => ipcRenderer.invoke('ai:listNotes', chatId),
    readNoteFile: (chatId: string, path: string) => ipcRenderer.invoke('ai:readNoteFile', chatId, path),
    setMemoryEnabled: (chatId: string, enabled: boolean) => ipcRenderer.invoke('ai:setMemoryEnabled', chatId, enabled),
    selectCodingDirectory: (chatId: string, enabled: boolean) => ipcRenderer.invoke('ai:selectCodingDirectory', chatId, enabled),
    resolveEvidence: (id: string) => ipcRenderer.invoke('ai:resolveEvidence', id),
    listMemoryClaims: () => ipcRenderer.invoke('ai:listMemoryClaims'),
    correctMemoryClaim: (value: { id: string; statement: string; correction: string }) => ipcRenderer.invoke('ai:correctMemoryClaim', value),
    previewContext: (scope: unknown) => ipcRenderer.invoke('ai:previewContext', scope),
    deleteNoteFile: (chatId: string, path: string) => ipcRenderer.invoke('ai:deleteNoteFile', chatId, path),
    clearMemory: () => ipcRenderer.invoke('ai:clearMemory'),
    getDebugLog: (limit?: number) => ipcRenderer.invoke('ai:getDebugLog', limit),
    clearDebugLog: () => ipcRenderer.invoke('ai:clearDebugLog'),
    listActions: () => ipcRenderer.invoke('ai:listActions'),
    saveActions: (actions: any) => ipcRenderer.invoke('ai:saveActions', actions),
    send: (chatId: string, text: string, options?: unknown) => ipcRenderer.invoke('ai:send', chatId, text, options),
    abort: (chatId: string) => ipcRenderer.invoke('ai:abort', chatId),
    onEvent: (callback: (event: any) => void) => subscribe('ai:event', callback)
  },

  // WeBot（v1.0 定时任务与笔记板）
  weBot: {
    listTasks: () => ipcRenderer.invoke('webot:listTasks'),
    createTask: (input: any) => ipcRenderer.invoke('webot:createTask', input),
    updateTask: (id: string, patch: any) => ipcRenderer.invoke('webot:updateTask', id, patch),
    deleteTask: (id: string) => ipcRenderer.invoke('webot:deleteTask', id),
    runNow: (id: string) => ipcRenderer.invoke('webot:runNow', id),
    listTranscripts: (taskId?: string) => ipcRenderer.invoke('webot:listTranscripts', taskId),
    openTranscriptInAi: (id: string) => ipcRenderer.invoke('webot:openTranscriptInAi', id),
    getTranscript: (id: string) => ipcRenderer.invoke('webot:getTranscript', id),
    listRuns: (taskId?: string) => ipcRenderer.invoke('webot:listRuns', taskId),
    listNotes: (options?: { taskId?: string; limit?: number }) => ipcRenderer.invoke('webot:listNotes', options),
    exportNote: (id: string) => ipcRenderer.invoke('webot:exportNote', id),
    getNote: (id: string) => ipcRenderer.invoke('webot:getNote', id),
    /** 置顶是笔记唯一的状态：已读/未读整条功能在 v1.0.1 删除。 */
    updateNote: (id: string, patch: { pinned?: boolean }) => ipcRenderer.invoke('webot:updateNote', id, patch),
    /** 逐条删除（卡片右上角的 ✕）。 */
    deleteNote: (id: string) => ipcRenderer.invoke('webot:deleteNote', id),
    clearNotes: () => ipcRenderer.invoke('webot:clearNotes'),
    /** 任务成功时的通知（主进程弹卡片后也会广播到这里）。 */
    onNote: (callback: (note: any) => void) => subscribe('webot:note', callback),
    onRunStarted: (callback: (run: any) => void) => subscribe('webot:runStarted', callback),
    /** 运行结束（成功/失败都有）：渲染层据此把「运行中」那一行换成终态。 */
    onRunFinished: (callback: (run: any) => void) => subscribe('webot:runFinished', callback)
  },

  // macOS 能力诊断（v1.0）：仅在 darwin 上返回真实结果
  diagnostics: {
    monitorSnapshot: () => ipcRenderer.invoke('diagnostics:monitorSnapshot'),
    collectMac: () => ipcRenderer.invoke('diagnostics:collectMac'),
    /** 跨平台诊断（v1.2 §5）：一组检查记录 + 本地诊断包导出 */
    collect: (options?: { full?: boolean }) => ipcRenderer.invoke('diagnostics:collect', options),
    exportBundle: (options?: { path?: string; includeLogs?: boolean; includeConfig?: boolean }) =>
      ipcRenderer.invoke('diagnostics:exportBundle', options),
    listLogs: () => ipcRenderer.invoke('diagnostics:listLogs'),
    readLog: (payload: { name: string; tailLines?: number }) => ipcRenderer.invoke('diagnostics:readLog', payload)
  },

  // 连接器（第三方工具，v1.0）。`connect` 收明文令牌，其余接口只出掩码。
  connectors: {
    list: () => ipcRenderer.invoke('connectors:list'),
    connect: (id: string, token: string) => ipcRenderer.invoke('connectors:connect', id, token),
    disconnect: (id: string) => ipcRenderer.invoke('connectors:disconnect', id),
    verify: (id: string) => ipcRenderer.invoke('connectors:verify', id),
    listTargets: (id: string) => ipcRenderer.invoke('connectors:listTargets', id),
    createTask: (id: string, input: any) => ipcRenderer.invoke('connectors:createTask', id, input),
    getAgentSettings: () => ipcRenderer.invoke('connectors:getAgentSettings'),
    setAgentSettings: (patch: { allowAgentWrite?: boolean }) => ipcRenderer.invoke('connectors:setAgentSettings', patch)
  },

  weclone: {
    generate: (opts?: { redact?: boolean }) => ipcRenderer.invoke('weclone:generate', opts),
    list: () => ipcRenderer.invoke('weclone:list'),
    get: (id: string) => ipcRenderer.invoke('weclone:get', id),
    /** 导出（生成）时的脱敏开关，持久化在配置里 */
    getRedact: () => ipcRenderer.invoke('weclone:getRedact'),
    setRedact: (enabled: boolean) => ipcRenderer.invoke('weclone:setRedact', enabled),
    // 纯本地：删除就是删掉本机目录，没有 remote 参数
    delete: (id: string) => ipcRenderer.invoke('weclone:delete', id),
    // on-device 对话：人格档案 + 本地检索都在主进程完成，不上传
    chat: (cloneId: string, message: string, history?: Array<{ role: string; content: string }>) =>
      ipcRenderer.invoke('weclone:chat', cloneId, message, history),
    cancel: () => ipcRenderer.invoke('weclone:cancel'),
    // 对话历史（本机文件）：回看 / 改标题 / 删除都走这几个通道
    listChats: (cloneId: string) => ipcRenderer.invoke('weclone:listChats', cloneId),
    getChat: (cloneId: string, chatId: string) => ipcRenderer.invoke('weclone:getChat', cloneId, chatId),
    saveChat: (payload: { cloneId: string; chatId?: string; turns: Array<{ role: 'user' | 'assistant'; content: string; at?: number }>; title?: string }) =>
      ipcRenderer.invoke('weclone:saveChat', payload),
    renameChat: (cloneId: string, chatId: string, title: string) => ipcRenderer.invoke('weclone:renameChat', cloneId, chatId, title),
    deleteChat: (cloneId: string, chatId: string) => ipcRenderer.invoke('weclone:deleteChat', cloneId, chatId),
    onProgress: (callback: (payload: any) => void) => subscribe('weclone:progress', callback),
    /**
     * 每个克隆自己的设置（v1.0.1）：拒答行为、脱敏开关等。
     * 存在克隆目录里的 settings.json —— 和它的档案、语料同生共死。
     */
    getSettings: (cloneId: string) => ipcRenderer.invoke('weclone:getSettings', cloneId),
    setSettings: (cloneId: string, patch: { refusal?: string }) =>
      ipcRenderer.invoke('weclone:setSettings', cloneId, patch)
  },

  /** 海报导出落盘（v1.2 §4）：PNG data URL → 真实文件；返回**真实写入路径** */
  poster: {
    saveImage: (payload: { dataUrl: string; fileName?: string; directory?: string }) =>
      ipcRenderer.invoke('poster:saveImage', payload)
  },

  /**
   * 全局搜索（v1.2 §6）：索引、查询、建议。
   *
   * 索引进度不在这里推 —— 它是长任务，走 `task:status` / liveTask 那套
   * （AGENTS.md 第三条铁律：进度不许存在页面 state 里）。
   */
  search: {
    semanticConfig: () => ipcRenderer.invoke('search:semanticConfig'),
    saveSemanticConfig: (config: import('./services/semanticIndex').LocalEmbeddingConfig) => ipcRenderer.invoke('search:saveSemanticConfig', config),
    buildSemantic: (options?: { scope?: import('./services/searchIndexService').SearchScope }) => ipcRenderer.invoke('search:buildSemantic', options),
    indexStatus: () => ipcRenderer.invoke('search:indexStatus'),
    buildIndex: (options?: { force?: boolean; wxid?: string }) => ipcRenderer.invoke('search:buildIndex', options),
    cancelIndex: () => ipcRenderer.invoke('search:cancelIndex'),
    query: (request: {
      text: string;
      scope?: { sessionIds?: string[]; senders?: string[]; from?: number; to?: number; kinds?: string[] };
      limit?: number;
      cursor?: number
    }) => ipcRenderer.invoke('search:query', request),
    suggest: (request: { prefix: string; limit?: number }) => ipcRenderer.invoke('search:suggest', request)
  },

  /**
   * 本地标注（v1.2 §6/§3）：标签、收藏、消息标记、保存的搜索。
   *
   * 按账号存在 `{userData}/annotations/accounts/`，与微信数据库无关；导出与阅读器共享会话收藏。
   */
  annotations: {
    list: (options?: { accountId: string }) => ipcRenderer.invoke('annotations:list', options),
    mutate: (payload: { op: string; payload?: any }, options?: { accountId: string }) => ipcRenderer.invoke('annotations:mutate', payload, options),
    export: (payload: { format: 'json' | 'csv' | 'md'; path: string }, options?: { accountId: string }) => ipcRenderer.invoke('annotations:export', payload, options)
  },

  /**
   * 密钥健康面板（v1.2 §10.4）。
   *
   * 只出指纹（首 4…末 4），完整密钥永不回到渲染层；写入走合并语义，
   * 一个库保存失败不会覆盖其它库的好密钥。
   */
  /** v1.3.5 锁定：锁定的聊天与消息（AI、导出、MCP 等一律读不到）。 */
  privacy: {
    list: () => ipcRenderer.invoke('privacy:list'),
    lockSessions: (entries: Array<{ id: string; name?: string }>) => ipcRenderer.invoke('privacy:lockSessions', entries),
    unlockSessions: (ids: string[]) => ipcRenderer.invoke('privacy:unlockSessions', ids),
    lockMessages: (sessionId: string, refs: Array<{ localId: string | number; createTime: number; serverId?: string }>, sessionName?: string) => ipcRenderer.invoke('privacy:lockMessages', sessionId, refs, sessionName),
    unlockMessages: (sessionId: string, refs?: Array<{ localId: string | number; createTime: number; serverId?: string }>) => ipcRenderer.invoke('privacy:unlockMessages', sessionId, refs),
    onChanged: (callback: () => void) => subscribe('privacy:changed', callback)
  },
  keyHealth: {
    get: () => ipcRenderer.invoke('keyHealth:get'),
    rescan: (options?: { kinds?: string[] }) => ipcRenderer.invoke('keyHealth:rescan', options),
    paste: (payload: { kind: string; text: string }) => ipcRenderer.invoke('keyHealth:paste', payload),
    clear: (payload: { kind: string }) => ipcRenderer.invoke('keyHealth:clear', payload)
  },

  /** 写操作前的自动快照（v1.2 §10.3）：安装触发器 / 删除朋友圈前先备份，可一键回滚。 */
  snapshot: {
    list: () => ipcRenderer.invoke('snapshot:list'),
    restore: (payload: { id: string; verifyOnly?: boolean; confirm?: boolean }) => ipcRenderer.invoke('snapshot:restore', payload)
  },

  /**
   * 长任务状态快照（v1.0.1）。
   *
   * 渲染进程可能被整个销毁重建（托盘隐藏销毁窗口 / 最小化 unload），而克隆
   * 生成、导出、连接都跑在主进程里。新文档启动时调一次 `status()` 就能把进度、
   * 日志、开始时间原样拿回来 —— 否则重建后的界面看起来像什么都没发生过。
   */
  task: {
    status: () => ipcRenderer.invoke('task:status'),
    onStatusChanged: (callback: (snapshots: any) => void) => {
      const listener = (_event: unknown, snapshots: any) => callback(snapshots)
      ipcRenderer.on('task:statusChanged', listener)
      return () => ipcRenderer.removeListener('task:statusChanged', listener)
    },
  },

  process: {
    platform: process.platform,
    arch: process.arch
  }
})
