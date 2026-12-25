/**
 * Weport MCP Server（v0.9.11）
 *
 * 基于 @modelcontextprotocol/sdk 的本地 MCP 服务（Streamable HTTP，127.0.0.1）。
 * 只读：所有工具落到既有的只读服务方法（chatService / groupAnalyticsService /
 * snsService / analyticsService），不提供写入 / 发送 / 删除能力。
 *
 * 认证：`Authorization: Bearer <token>`，token 取自 config `mcpToken`
 * （缺失时自动生成并持久化），兼容回退到 `httpApiToken`。
 *
 * 端口：config `mcpPort`，默认 5032（与 httpService 的 5031 错开）。
 *
 * AI 宿主接入：
 * - 支持 Streamable HTTP 的宿主直接指向 http://127.0.0.1:5032/mcp
 * - Claude Desktop / 仅支持 stdio 的宿主：scripts/mcp-stdio-bridge.cjs
 *   （打包后 resources/mcp/mcp-stdio-bridge.cjs），见 RELEASE_NOTES.md
 */
import http from 'http'
import { randomBytes, randomUUID } from 'crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { ConfigService } from './config'
import { chatService } from './chatService'
import { getWeBotService } from './weBotRegistry'
import { snsService } from './snsService'
import { analyticsService } from './analyticsService'
import { groupAnalyticsService } from './groupAnalyticsService'
import { dataAccessService, assertDataScope, restrictSearchResult, type DataAccessGrant } from './dataAccessService'
import { retrieveIndexedMessages, lastIndexCommit, syncSearchIndex } from './searchRetrieval'
import { activityOrder, attachText, describeMessage, iso, messagePage, SessionPages } from './mcpResults'
import { imageFailure, loadMessageImage, messageImageSchema, type MessageImageDeps, type MessageImageRequest } from './mcpImage'

/** Picture re-encode for `get_message_image`: JPEG, longest edge <= maxEdge (never upscaled). */
async function resizeMessageImage(base64: string, maxEdge: number): Promise<{ data: string; mimeType: string }> {
  const { nativeImage } = await import('electron')
  const image = nativeImage.createFromBuffer(Buffer.from(base64, 'base64'))
  if (image.isEmpty()) throw new Error('decode failed')
  const { width, height } = image.getSize()
  const scale = Math.min(1, maxEdge / Math.max(width, height))
  const sized = scale < 1 ? image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' }) : image
  return { data: sized.toJPEG(85).toString('base64'), mimeType: 'image/jpeg' }
}

function messageImage(request: MessageImageRequest) {
  const deps: MessageImageDeps = {
    getMessage: (identity) => chatService.getMessageByIdentity(identity),
    getImageData: (identity) => chatService.getImageDataByIdentity(identity, { excludeThumbnail: true }),
    resize: resizeMessageImage,
  }
  return loadMessageImage(request, deps)
}

const sessionSchema = {
  limit: z.number().int().min(1).max(500).optional(),
  cursor: z.string().uuid().optional().describe('Continue the same activity-ordered snapshot for up to five minutes'),
}
function envelope(value:unknown) {
  const snapshot = chatService.isReadOnlySnapshot?.() === true
  return { lastSyncedAt: iso(lastIndexCommit()), source: snapshot ? 'history-snapshot' : 'database',
    ...(value as object) }
}
function searchResponse(result:Awaited<ReturnType<typeof retrieveIndexedMessages>>, refreshed = false) {
  const indexedThrough = iso(result.coverage?.indexedAt)
  const hits = result.hits.map(describeMessage)
  const incomplete = refreshed && (!indexedThrough || result.coverage?.stale || result.coverage?.indexTruncated ||
    result.coverage?.failedTables?.length || chatService.isReadOnlySnapshot?.())
  return { ...result, hits, messages:hits, success: !result.error && !incomplete,
    ...(incomplete ? {error:'Source changed or index incomplete. Retry refresh.'} : {}),
    lastSyncedAt:indexedThrough, indexedThrough, indexStale:result.coverage?.stale ?? null }
}

interface McpHttpSession {
  server: McpServer
  transport: StreamableHTTPServerTransport
  principal?: string
}

class McpService {
  private server: http.Server | null = null
  private port = 5032
  private host = '127.0.0.1'
  private running = false
  private token = ''
  private sessions = new Map<string, McpHttpSession>()
  private configService: ConfigService

  constructor() {
    this.configService = ConfigService.getInstance()
  }

  private resolveToken(): string {
    const explicit = String(this.configService.get('mcpToken') || '').trim()
    if (explicit) return explicit
    const fallback = String(this.configService.get('httpApiToken') || '').trim()
    if (fallback) return fallback
    const generated = randomBytes(16).toString('hex')
    this.configService.set('mcpToken', generated)
    return generated
  }

  private authorize(req: http.IncomingMessage): 'administrator' | DataAccessGrant | undefined {
    const header = String(req.headers.authorization || '')
    if (this.token && header === `Bearer ${this.token}`) return 'administrator'
    if (!/^Bearer [a-f0-9]{64}$/.test(header)) return undefined
    try { return dataAccessService.authenticate(header.slice(7)) }
    catch { return undefined }
  }

  private currentAccount(): string {
    return String(this.configService.getMyWxidCleaned?.() || this.configService.get('myWxid') || '').trim()
  }

  private registerScopedTools(server: McpServer, grant: DataAccessGrant): void {
    const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(envelope(value)) }] })
    const pages = new SessionPages()
    const check = (sessionId?: string) => {
      if (!dataAccessService.active(grant.id)) throw new Error('Client grant expired or was revoked.')
      assertDataScope(grant, this.currentAccount(), sessionId)
    }
    server.registerTool('list_sessions', { description: 'List chats inside this client scope.', inputSchema: sessionSchema }, async ({limit,cursor}) => {
      check()
      const scope = { accountId:grant.accountId, from:grant.from, to:grant.to, fromIso:iso(grant.from), toIso:iso(grant.to) }
      if (cursor) return text({...pages.next(grant.id,cursor,limit),scope})
      const result = await chatService.getSessions()
      check()
      if (!result.success) return text({success:false,error:result.error, scope})
      const rows = (result.sessions || []).filter(row => grant.sessionIds.includes(row.username))
        .map(row => ({...row, lastTimestamp: row.lastTimestamp*1000 >= grant.from && row.lastTimestamp*1000 <= grant.to ? row.lastTimestamp : 0}))
        .sort(activityOrder).map(row => ({ username: row.username, displayName: row.displayName, type: row.type }))
      return text({...pages.start(grant.id,rows,limit),scope})
    })
    server.registerTool('get_messages', { description: 'Read one authorized chat inside the fixed date range.', inputSchema: {
      sessionId: z.string().min(1), limit: z.number().int().min(1).max(500).optional(), offset: z.number().int().min(0).optional(),
    } }, async ({ sessionId, limit, offset }) => {
      check(sessionId)
      const result = await chatService.getMessages(sessionId, offset || 0, limit || 50, grant.from, grant.to)
      check(sessionId)
      return text({ ...messagePage({...result,messages:result.messages?.filter(row => row.createTime * 1000 >= grant.from && row.createTime * 1000 <= grant.to)},offset || 0), scope: { accountId: grant.accountId, from: grant.from, to: grant.to, fromIso:iso(grant.from), toIso:iso(grant.to) } })
    })
    server.registerTool('get_message_image', { description: 'Return the picture of one image message inside the authorized chats and dates. Pass sessionId plus localId and createTime from get_messages.', inputSchema: messageImageSchema }, async (args) => {
      check(args.sessionId)
      const ms = args.createTime * 1000
      if (ms < grant.from || ms > grant.to) return imageFailure('This message is outside the authorized date range.')
      const result = await messageImage(args)
      check(args.sessionId)
      return result
    })
    server.registerTool('search_messages', { description: 'Search only authorized chats and dates.', inputSchema: {
      keyword: z.string().min(1), sessionId: z.string().optional(), limit: z.number().int().min(1).max(200).optional(),
    } }, async ({ keyword, sessionId, limit }) => {
      check(sessionId)
      const result = await retrieveIndexedMessages({ text: keyword, limit: limit || 50, scope: { sessionIds: sessionId ? [sessionId] : grant.sessionIds, from: grant.from, to: grant.to } })
      check(sessionId)
      return text(searchResponse(restrictSearchResult(result, grant)))
    })
  }

  private registerTools(server: McpServer): void {
    const pages = new SessionPages()
    const text = (payload: unknown) => ({
      content: [{ type: 'text' as const, text: JSON.stringify(envelope(payload), null, 2) }],
    })

    server.registerTool(
      'list_bot_notes',
      {
        title: '列出 WeBot 笔记',
        description: 'WeBot 定时任务留下的笔记（只读）。每条笔记包含任务标题、结论正文、时间与引用过的会话。只包含成功的运行。',
        inputSchema: {
          taskId: z.string().optional().describe('只返回某个任务的笔记'),
          limit: z.number().int().min(1).max(500).optional().describe('最多返回数量，默认 200'),
        },
      },
      async ({ taskId, limit }) => {
        const service = getWeBotService()
        if (!service) return text({ success: false, error: 'WeBot 服务未启动' })
        return text({
          success: true,
          notes: service.listNotes({ taskId, limit: limit || 200 }),
        })
      },
    )

    server.registerTool(
      'get_bot_note',
      {
        title: '读取单条 WeBot 笔记',
        description: '按 id 读取一条 WeBot 笔记的完整内容（只读）',
        inputSchema: { id: z.string().min(1).describe('笔记 id') },
      },
      async ({ id }) => {
        const service = getWeBotService()
        if (!service) return text({ success: false, error: 'WeBot 服务未启动' })
        const note = service.getNote(id)
        return text(note ? { success: true, note } : { success: false, error: '笔记不存在' })
      },
    )

    server.registerTool(
      'get_mute_report',
      {
        title: '会话免打扰自检',
        description:
          '报告「跟随微信消息免打扰」这条链路是否真的在工作：原生接口是否可用、请求了多少会话、原生返回了多少个键、其中多少条被标为免打扰。只读。',
        inputSchema: { limit: z.number().int().min(1).max(500).optional().describe('最多返回多少个会话，默认 40') },
      },
      async ({ limit }) => text(await chatService.getSessionMuteReport(limit || 40)),
    )

    server.registerTool(
      'list_bot_tasks',
      {
        title: '列出 WeBot 任务',
        description: '列出 WeBot 定时任务及其下一次执行时间（只读）',
        inputSchema: {},
      },
      async () => {
        const service = getWeBotService()
        if (!service) return text({ success: false, error: 'WeBot 服务未启动' })
        return text({ success: true, tasks: service.listTasks() })
      },
    )

    server.registerTool(
      'list_sessions',
      {
        title: '列出会话',
        description: '列出所有聊天会话（私聊与群聊）及其消息量提示',
        inputSchema: sessionSchema,
      },
      async ({ limit,cursor }) => {
        const owner = this.currentAccount()
        if (cursor) return text(pages.next(owner,cursor,limit))
        const r = await chatService.getSessions()
        if (owner !== this.currentAccount()) return text({success:false,error:'Account changed'})
        if (!r.success) return text(r)
        const sessions = [...(r.sessions || [])].sort(activityOrder).map((s) => ({
          username: s.username,
          displayName: s.displayName || s.username,
          lastTimestamp: s.lastTimestamp,
          lastTimestampIso: iso(s.lastTimestamp,true),
          messageCountHint: s.messageCountHint ?? null,
          isFolded: s.isFolded ?? false,
          isMuted: s.isMuted ?? null,
        }))
        return text(pages.start(owner,sessions,limit))
      },
    )

    server.registerTool(
      'get_messages',
      {
        title: '获取会话消息',
        description: '读取指定会话的消息列表（只读）',
        inputSchema: {
          sessionId: z.string().min(1).describe('会话ID（username，如 wxid_xxx 或 xxx@chatroom）'),
          limit: z.number().int().min(1).max(500).optional().describe('消息条数，默认 50'),
          offset: z.number().int().min(0).optional().describe('偏移量，默认 0'),
          includeAttachmentText: z.boolean().optional().describe('读取已下载并校验的 UTF-8 文本附件，每页最多 8 个、合计 256 KiB'),
        },
      },
      async ({ sessionId, limit, offset, includeAttachmentText }) => {
        const account = this.currentAccount()
        const source = await chatService.getMessages(sessionId, offset || 0, limit || 50)
        const r = includeAttachmentText ? {...source, messages:source.messages?.map(row => ({...row}))} : source
        if (includeAttachmentText && r.success && r.messages && account && account === this.currentAccount()) {
          const { exportService } = await import('./export')
          await attachText(r.messages, async row => {
            if (account !== this.currentAccount()) return
            return (await exportService.context.resolveLocalFileAttachment(row)).localPath
          })
        }
        if (account !== this.currentAccount()) return text({success:false,error:'Account changed',nextOffset:null})
        return text(messagePage(r,offset || 0))
      },
    )

    server.registerTool(
      'search_messages',
      {
        title: '搜索消息',
        description: '查询本机消息索引（需先在搜索页建立索引），返回命中、精确来源和覆盖范围；可限定会话。索引快照不代表实时历史。',
        inputSchema: {
          keyword: z.string().min(1).describe('搜索关键词'),
          refresh: z.boolean().optional().describe('等待当前账号完成索引同步后再搜索，离线快照或不完整同步返回失败'),
          sessionId: z.string().optional().describe('限定会话ID，不传则全库搜索'),
          limit: z.number().int().min(1).max(200).optional().describe('最多返回数量，默认 50'),
        },
      },
      async ({ keyword, sessionId, limit, refresh }) => {
        const account = this.currentAccount()
        if (!account) return text({ success: false, error: 'Connect an account before searching its index.', messages: [] })
        if (refresh) {
          try { await syncSearchIndex() }
          catch (e) { return text({success:false,error:String(e),messages:[],indexStale:true}) }
          if (account !== this.currentAccount()) return text({success:false,error:'Account changed during refresh.',messages:[]})
        }
        const result = await retrieveIndexedMessages({ text: keyword, limit: limit || 50,
          scope: sessionId ? { sessionIds: [sessionId] } : {} })
        if (this.currentAccount() !== account) return text({ success: false, error: 'Account changed during search.', messages: [] })
        // Keep the legacy messages field as an alias; entries are indexed hits with exact provenance.
        return text(searchResponse(result,refresh))
      },
    )

    server.registerTool(
      'get_message_image',
      {
        title: '读取图片消息的图片',
        description: '返回一条图片消息的图片本身（只读）。sessionId、localId、createTime 取自 get_messages 返回的图片消息。',
        inputSchema: messageImageSchema,
      },
      async (args) => messageImage(args),
    )

    server.registerTool(
      'get_contacts',
      {
        title: '获取联系人信息',
        description: '批量获取联系人的显示名与本地头像 URL',
        inputSchema: { usernames: z.array(z.string().min(1)).min(1).max(100).describe('联系人 username 列表') },
      },
      async ({ usernames }) => {
        const r = await chatService.enrichSessionsContactInfo(usernames)
        return text(r)
      },
    )

    server.registerTool(
      'list_groups',
      {
        title: '列出群聊',
        description: '列出全部群聊及其成员数 / 消息数',
        inputSchema: {},
      },
      async () => {
        const r = await groupAnalyticsService.getGroupChats()
        return text(r)
      },
    )

    server.registerTool(
      'get_group_members',
      {
        title: '获取群成员',
        description: '获取群聊成员列表（含消息量）',
        inputSchema: { chatroomId: z.string().min(1).describe('群聊ID（xxx@chatroom）') },
      },
      async ({ chatroomId }) => {
        const [members, panel] = await Promise.all([
          groupAnalyticsService.getGroupMembers(chatroomId),
          groupAnalyticsService.getGroupMembersPanelData(chatroomId, { includeMessageCounts: true }).catch(() => null),
        ])
        const counts = new Map<string, number>()
        if (panel?.success && panel.data) for (const m of panel.data) counts.set(m.username, m.messageCount)
        const membersOut = (members.success ? members.data || [] : []).map((m) => ({
          username: m.username,
          displayName: m.displayName,
          nickname: m.nickname || null,
          alias: m.alias || null,
          remark: m.remark || null,
          groupNickname: m.groupNickname || null,
          isOwner: m.isOwner ?? false,
          messageCount: counts.get(m.username) ?? null,
        }))
        return text({ success: true, members: membersOut })
      },
    )

    server.registerTool(
      'get_group_stats',
      {
        title: '获取群聊统计',
        description: '群聊活跃时段 / 媒体构成 / 24×7 活跃热力图',
        inputSchema: { chatroomId: z.string().min(1).describe('群聊ID（xxx@chatroom）') },
      },
      async ({ chatroomId }) => {
        const [hours, media, heatmap] = await Promise.all([
          groupAnalyticsService.getGroupActiveHours(chatroomId, 0, 0),
          groupAnalyticsService.getGroupMediaStats(chatroomId, 0, 0),
          groupAnalyticsService.getGroupActivityHeatmap(chatroomId, 0, 0),
        ])
        return text({ success: true, hours: hours.data || null, media: media.data || null, activityHeatmap: heatmap.data || null })
      },
    )

    server.registerTool(
      'get_sns_timeline',
      {
        title: '获取朋友圈时间线',
        description: '读取朋友圈动态（只读）',
        inputSchema: {
          limit: z.number().int().min(1).max(200).optional().describe('数量，默认 20'),
          offset: z.number().int().min(0).optional().describe('偏移，默认 0'),
        },
      },
      async ({ limit, offset }) => {
        const r = await snsService.getTimeline(limit || 20, offset || 0)
        return text(r)
      },
    )

    server.registerTool(
      'get_sns_stats',
      {
        title: '朋友圈统计',
        description: '朋友圈总量统计（动态数 / 好友数）',
        inputSchema: {},
      },
      async () => {
        const r = await snsService.getExportStats({ allowTimelineFallback: true })
        return text(r)
      },
    )

    server.registerTool(
      'get_statistics',
      {
        title: '获取全局统计',
        description: '全局聊天统计（总量 / 类型构成 / 时段分布）',
        inputSchema: {},
      },
      async () => {
        const [stats, time] = await Promise.all([
          analyticsService.getOverallStatistics(),
          analyticsService.getTimeDistribution(),
        ])
        return text({ success: true, statistics: stats.data || null, timeDistribution: time.data || null })
      },
    )

    server.registerTool(
      'get_contact_rankings',
      {
        title: '联系排行榜',
        description: '按消息量排名的联系人 Top 榜',
        inputSchema: { limit: z.number().int().min(1).max(500).optional(), offset:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER-501).optional() },
      },
      async ({ limit = 20, offset = 0 }) => {
        const r = await analyticsService.getContactRankings(offset+limit+1)
        if (!r.success) return text({...r,nextOffset:null})
        const data = (r.data || []).slice(offset,offset+limit).map(row => ({...row,lastMessageTimeIso:iso(row.lastMessageTime,true)}))
        const hasMore = (r.data?.length || 0) > offset+limit
        return text({...r,data,hasMore,nextOffset:hasMore ? offset+limit : null})
      },
    )

    server.registerTool(
      'get_daily_activity',
      {
        title: '每日活跃度',
        description: '每日消息量（全部 / 我发送），日历热力图数据源',
        inputSchema: {},
      },
      async () => {
        const r = await analyticsService.getDailyActivity()
        return text(r)
      },
    )

    server.registerTool(
      'get_word_frequency',
      {
        title: '高频词统计',
        description: '全局文本消息高频词（词云数据源）',
        inputSchema: { limit: z.number().int().min(1).max(200).optional().describe('词数，默认 60') },
      },
      async ({ limit }) => {
        const r = await analyticsService.getWordFrequency(limit || 60)
        return text(r)
      },
    )
  }

  private async createSession(grant?: DataAccessGrant, principal?: string): Promise<McpHttpSession> {
    const server = new McpServer({ name: 'weport-mcp', version: '1.0.0' })
    if (grant) this.registerScopedTools(server, grant)
    else this.registerTools(server)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId: string) => {
        // sessionId 在首个 initialize 请求到达时才生成（handleRequest 内部），
        // 只能通过该回调把会话登记到 map 中（过早登记 key 为 undefined 会丢失会话）
        if (!this.sessions.has(sessionId)) {
          this.sessions.set(sessionId, { server, transport, principal })
        }
      },
    })
    transport.onerror = (err: Error) => console.error('[McpService] transport error:', err)
    transport.onclose = () => {
      if (transport.sessionId) this.sessions.delete(transport.sessionId)
    }
    await server.connect(transport)
    return { server, transport, principal }
  }

  async start(port?: number, host?: string): Promise<{ success: boolean; port?: number; error?: string }> {
    if (this.running && this.server) return { success: true, port: this.port }
    if (typeof port === 'number' && Number.isFinite(port) && port > 0) this.port = Math.floor(port)
    if (host) this.host = host
    this.token = this.resolveToken()

    const httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    httpServer.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        void this.stop()
      }
    })

    return new Promise((resolve) => {
      httpServer.once('error', (err: NodeJS.ErrnoException) => {
        this.server = null
        resolve({ success: false, error: err.code === 'EADDRINUSE' ? `端口 ${this.port} 已被占用` : err.message })
      })
      httpServer.listen(this.port, this.host, () => {
        this.server = httpServer
        this.running = true
        console.log(`[McpService] MCP 服务已启动: http://${this.host}:${this.port}/mcp (token ${this.token ? '已配置' : '无'})`)
        resolve({ success: true, port: this.port })
      })
    })
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Native MCP clients omit Origin. Browser requests must come from this
    // endpoint, rather than an arbitrary website reaching a local service.
    const origin = req.headers.origin
    if (origin && origin !== `http://${this.host}:${this.port}`) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ success: false, error: '不允许的 Origin' }))
      return
    }
    const authenticated = this.authorize(req)
    if (!authenticated) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ success: false, error: '未授权：需要正确的 Bearer Token' }))
      return
    }

    let url: URL
    try {
      url = new URL(req.url || '/', `http://${this.host}:${this.port}`)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ success: false, error: '无效的请求 URL' }))
      return
    }
    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ success: false, error: '未知路径' }))
      return
    }

    try {
      const grant = authenticated === 'administrator' ? undefined : authenticated
      const principal = authenticated === 'administrator' ? 'administrator' : authenticated.id
      const sessionId = String(req.headers['mcp-session-id'] || '')
      let session = sessionId ? this.sessions.get(sessionId) : undefined
      if (session && session.principal !== undefined && session.principal !== principal) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'This MCP session belongs to another client.' }))
        return
      }

      // An unknown/terminated session must not become a new transport: the
      // client needs 404 to restart initialization without its old session ID.
      if (sessionId && !session) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ success: false, error: 'MCP 会话不存在或已结束' }))
        return
      }

      if (req.method === 'DELETE') {
        if (!session) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ success: false, error: '缺少 MCP 会话 ID' }))
          return
        }
        if (session) {
          await session.transport.close()
          this.sessions.delete(sessionId)
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end('{}')
        return
      }

      if (!session) {
        session = await this.createSession(grant, principal)
      }

      if (req.method === 'GET') {
        await session.transport.handleRequest(req, res)
        return
      }

      if (req.method === 'POST') {
        const raw = await readBody(req)
        let parsedBody: unknown
        if (raw) {
          try { parsedBody = JSON.parse(raw) } catch { parsedBody = raw }
        }
        await session.transport.handleRequest(req, res, parsedBody)
        return
      }

      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ success: false, error: '方法不支持' }))
    } catch (e) {
      console.error('[McpService] request error:', e)
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ success: false, error: String((e as Error)?.message || e) }))
      }
    }
  }

  async stop(): Promise<void> {
    this.running = false
    for (const session of Array.from(this.sessions.values())) {
      try { await session.transport.close() } catch { /* noop */ }
    }
    this.sessions.clear()
    const server = this.server
    this.server = null
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        try { server.closeAllConnections?.() } catch { /* noop */ }
        setTimeout(resolve, 1000)
      })
    }
  }

  getStatus(): { running: boolean; port: number; host: string; tokenConfigured: boolean } {
    return { running: this.running, port: this.port, host: this.host, tokenConfigured: !!this.token }
  }
}

function readBody(req: http.IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => resolve(chunks.length > 0 ? Buffer.concat(chunks).toString('utf-8') : undefined))
    req.on('error', reject)
  })
}

export const mcpService = new McpService()
