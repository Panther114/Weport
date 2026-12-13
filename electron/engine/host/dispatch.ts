/**
 * Host message protocol: `{ id, type, payload }` → `{ id, result } | { id, error }`.
 *
 * Each entry unpacks the payload fields of one request type (field names are
 * part of the protocol used by wcdbService) and calls the engine method.
 * A type whose method the engine does not provide answers with an error, so
 * coverage gaps are visible in the replay harness instead of failing silently.
 */
type Payload = Record<string, any>
type Handler = (core: any, p: Payload) => unknown

/** Engine method names that host requests call. */
export const HOST_METHODS = new Set<string>()

const call = (method: string, ...fields: string[]): Handler => {
  HOST_METHODS.add(method)
  return (core, p) => {
  const fn = typeof core.resolve === 'function' ? core.resolve(method) : typeof core[method] === 'function' ? core[method].bind(core) : null
  if (!fn) throw new NotImplementedError(method)
  return fn(...fields.map((field) => p?.[field]))
  }
}

const ok = (run?: (core: any, p: Payload) => unknown): Handler => async (core, p) => {
  await run?.(core, p)
  return { success: true }
}

export const HANDLERS: Record<string, Handler> = {
  setPaths: ok((core, p) => core.setPaths(p.resourcesPath, p.userDataPath)),
  setLogEnabled: ok((core, p) => core.setLogEnabled(p.enabled)),
  setMonitor: (core, p) => (core.resolve?.('setMonitor') ? core.resolve('setMonitor')(p) : { success: true }),
  testConnection: call('testConnection', 'accountDir', 'hexKey'),
  open: call('open', 'accountDir', 'hexKey'),
  openScanned: call('openScanned', 'accountDir', 'keys'),
  cancelScannedOpen: ok(),
  getLastInitError: call('getLastInitError'),
  close: ok((core) => core.close()),
  shutdown: ok((core) => core.shutdown()),
  isConnected: call('isConnected'),
  getLogs: call('getLogs'),

  getSessions: call('getSessions'),
  markAllSessionsRead: call('markAllSessionsRead'),
  getMessages: call('getMessages', 'sessionId', 'limit', 'offset'),
  getNewMessages: call('getNewMessages', 'sessionId', 'minTime', 'limit'),
  getMessageCount: call('getMessageCount', 'sessionId'),
  getMessageByServerId: call('getMessageByServerId', 'sessionId', 'svrid'),
  getMessageById: call('getMessageById', 'sessionId', 'localId'),
  getMessageCounts: call('getMessageCounts', 'sessionIds'),
  getSessionMessageCounts: call('getSessionMessageCounts', 'sessionIds'),
  getSessionMessageTypeStats: call('getSessionMessageTypeStats', 'sessionId', 'beginTimestamp', 'endTimestamp'),
  getSessionMessageTypeStatsBatch: call('getSessionMessageTypeStatsBatch', 'sessionIds', 'options'),
  getSessionMessageDateCounts: call('getSessionMessageDateCounts', 'sessionId'),
  getSessionMessageDateCountsBatch: call('getSessionMessageDateCountsBatch', 'sessionIds'),
  getMessagesByType: call('getMessagesByType', 'sessionId', 'localType', 'ascending', 'limit', 'offset'),
  getMediaStream: call('getMediaStream', 'options'),
  getMessageTables: call('getMessageTables', 'sessionId'),
  getMessageTableStats: call('getMessageTableStats', 'sessionId'),
  getMessageDates: call('getMessageDates', 'sessionId'),
  getMessageMeta: call('getMessageMeta', 'dbPath', 'tableName', 'limit', 'offset'),
  getMessageTableColumns: call('getMessageTableColumns', 'dbPath', 'tableName'),
  getMessageTableTimeRange: call('getMessageTableTimeRange', 'dbPath', 'tableName'),
  listTables: call('listTables', 'kind', 'dbPath'),
  getTableSchema: call('getTableSchema', 'kind', 'dbPath', 'tableName'),
  exportTableSnapshot: call('exportTableSnapshot', 'kind', 'dbPath', 'tableName', 'outputPath'),
  importTableSnapshot: call('importTableSnapshot', 'kind', 'dbPath', 'tableName', 'inputPath'),
  importTableSnapshotWithSchema: call('importTableSnapshotWithSchema', 'kind', 'dbPath', 'tableName', 'inputPath', 'createTableSql'),
  searchMessages: call('searchMessages', 'keyword', 'sessionId', 'limit', 'offset', 'beginTimestamp', 'endTimestamp'),

  openMessageCursor: call('openMessageCursor', 'sessionId', 'batchSize', 'ascending', 'beginTimestamp', 'endTimestamp'),
  fetchMessageBatch: call('fetchMessageBatch', 'cursor', 'analyticsProjection'),
  closeMessageCursor: call('closeMessageCursor', 'cursor'),
  execQuery: call('execQuery', 'kind', 'path', 'sql', 'params'),

  getDisplayNames: call('getDisplayNames', 'usernames'),
  getAvatarUrls: call('getAvatarUrls', 'usernames'),
  getHeadImageBuffers: call('getHeadImageBuffers', 'usernames'),
  getContact: call('getContact', 'username'),
  getContactStatus: call('getContactStatus', 'usernames'),
  getContactTypeCounts: call('getContactTypeCounts'),
  getContactsCompact: call('getContactsCompact', 'usernames'),
  getContactAliasMap: call('getContactAliasMap', 'usernames'),
  getContactFriendFlags: call('getContactFriendFlags', 'usernames'),
  getChatRoomExtBuffer: call('getChatRoomExtBuffer', 'chatroomId'),
  getGroupMemberCount: call('getGroupMemberCount', 'chatroomId'),
  getGroupMemberCounts: call('getGroupMemberCounts', 'chatroomIds'),
  getGroupMembers: call('getGroupMembers', 'chatroomId'),
  getGroupNicknames: call('getGroupNicknames', 'chatroomId'),

  getAggregateStats: call('getAggregateStats', 'sessionIds', 'beginTimestamp', 'endTimestamp'),
  getAvailableYears: call('getAvailableYears', 'sessionIds'),
  getAnnualReportStats: call('getAnnualReportStats', 'sessionIds', 'beginTimestamp', 'endTimestamp'),
  getAnnualReportExtras: call('getAnnualReportExtras', 'sessionIds', 'beginTimestamp', 'endTimestamp', 'peakDayBegin', 'peakDayEnd'),
  getDualReportStats: call('getDualReportStats', 'sessionId', 'beginTimestamp', 'endTimestamp'),
  getGroupStats: call('getGroupStats', 'chatroomId', 'beginTimestamp', 'endTimestamp'),
  getMyFootprintStats: (core, p) => call('getMyFootprintStats', 'options')(core, { options: p?.options || {} }),

  getEmoticonCdnUrl: call('getEmoticonCdnUrl', 'dbPath', 'md5'),
  getEmoticonCaption: call('getEmoticonCaption', 'dbPath', 'md5'),
  getEmoticonCaptionStrict: call('getEmoticonCaptionStrict', 'md5'),
  listMessageDbs: call('listMessageDbs'),
  listMediaDbs: call('listMediaDbs'),
  getVoiceData: call('getVoiceData', 'sessionId', 'createTime', 'candidates', 'localId', 'svrId'),
  getVoiceDataBatch: call('getVoiceDataBatch', 'requests'),
  getMediaSchemaSummary: call('getMediaSchemaSummary', 'dbPath'),
  resolveImageHardlink: call('resolveImageHardlink', 'md5', 'accountDir'),
  resolveImageHardlinkBatch: call('resolveImageHardlinkBatch', 'requests'),
  resolveVideoHardlinkMd5: call('resolveVideoHardlinkMd5', 'md5', 'dbPath'),
  resolveVideoHardlinkMd5Batch: call('resolveVideoHardlinkMd5Batch', 'requests'),

  getSnsTimeline: call('getSnsTimeline', 'limit', 'offset', 'usernames', 'keyword', 'startTime', 'endTime'),
  getSnsAnnualStats: call('getSnsAnnualStats', 'beginTimestamp', 'endTimestamp'),
  getSnsUsernames: call('getSnsUsernames'),
  getSnsExportStats: call('getSnsExportStats', 'myWxid'),

  checkMessageAntiRevokeTriggers: call('checkMessageAntiRevokeTriggers', 'sessionIds'),
  installMessageAntiRevokeTriggers: call('installMessageAntiRevokeTriggers', 'sessionIds'),
  uninstallMessageAntiRevokeTriggers: call('uninstallMessageAntiRevokeTriggers', 'sessionIds'),
  installSnsBlockDeleteTrigger: call('installSnsBlockDeleteTrigger'),
  uninstallSnsBlockDeleteTrigger: call('uninstallSnsBlockDeleteTrigger'),
  checkSnsBlockDeleteTrigger: call('checkSnsBlockDeleteTrigger'),
  deleteSnsPost: call('deleteSnsPost', 'postId'),
  updateMessage: call('updateMessage', 'sessionId', 'localId', 'createTime', 'newContent'),
  deleteMessage: call('deleteMessage', 'sessionId', 'localId', 'createTime', 'dbPathHint'),
  verifyUser: call('verifyUser', 'message', 'hwnd'),
}

export class NotImplementedError extends Error {
  constructor(readonly method: string) {
    super(`engine method not implemented: ${method}`)
  }
}

export async function dispatch(core: unknown, type: string, payload: Payload): Promise<{ result?: unknown; error?: string }> {
  const handler = HANDLERS[type]
  if (!handler) return { error: `Unknown method: ${type}` }
  try {
    return { result: await handler(core, payload || {}) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}
