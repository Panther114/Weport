// The engine-facing IPC call matrix recorded for differential testing.
// Each entry: { id, method, args }. `method` is a dotted path under
// window.electronAPI. The matrix only reads; write channels are exercised by
// separate write tests on private copies.

export const EXPORT_FORMATS = ['txt', 'json', 'html', 'markdown', 'chatlab', 'chatlab-jsonl', 'arkme-json', 'weclone', 'sql', 'excel']

export function CALL_MATRIX({ chats, group, contacts }) {
  const calls = []
  const add = (id, method, ...args) => calls.push({ id, method, args })

  add('chat.getSessions', 'chat.getSessions')
  add('chat.enrichSessionsContactInfo', 'chat.enrichSessionsContactInfo', chats)
  add('chat.getSessionStatuses', 'chat.getSessionStatuses', chats)
  add('chat.getSessionMessageCounts', 'chat.getSessionMessageCounts', chats)
  for (const chat of chats) {
    add(`chat.getMessages:${chat}:latest`, 'chat.getMessages', chat, 0, 50)
    add(`chat.getMessages:${chat}:page1`, 'chat.getMessages', chat, 0, 2)
    add(`chat.getMessages:${chat}:page2`, 'chat.getMessages', chat, 2, 2)
    add(`chat.getMessages:${chat}:ascending`, 'chat.getMessages', chat, 0, 50, 0, 0, true)
    add(`chat.getMessages:${chat}:range`, 'chat.getMessages', chat, 0, 50, 1765000000, 1765010000)
    add(`chat.getMessageDates:${chat}`, 'chat.getMessageDates', chat)
    add(`chat.getNewMessages:${chat}`, 'chat.getNewMessages', chat, 1765000000, 50)
    add(`chat.getContactAvatar:${chat}`, 'chat.getContactAvatar', chat)
  }
  add('chat.searchMessages:global', 'chat.searchMessages', 'garden')
  add('chat.searchMessages:session', 'chat.searchMessages', 'delivery', chats[0])
  add('chat.searchMessages:range', 'chat.searchMessages', 'the', undefined, 50, 0, 1765000000, 1765100000)
  add('chat.getAntiRevokeSessions', 'chat.getAntiRevokeSessions')
  add('chat.checkAntiRevokeTriggers', 'chat.checkAntiRevokeTriggers', chats)

  add('groupAnalytics.getGroupChats', 'groupAnalytics.getGroupChats')
  add('groupAnalytics.getGroupMembers', 'groupAnalytics.getGroupMembers', group)
  add('groupAnalytics.getGroupMembersPanelData', 'groupAnalytics.getGroupMembersPanelData', group)
  add('groupAnalytics.getGroupMessageRanking', 'groupAnalytics.getGroupMessageRanking', group)
  add('groupAnalytics.getGroupActiveHours', 'groupAnalytics.getGroupActiveHours', group)
  add('groupAnalytics.getGroupMediaStats', 'groupAnalytics.getGroupMediaStats', group)
  add('groupAnalytics.getGroupActivityHeatmap', 'groupAnalytics.getGroupActivityHeatmap', group)

  add('analytics.getOverallStatistics', 'analytics.getOverallStatistics')
  add('analytics.getContactRankings', 'analytics.getContactRankings')
  add('analytics.getTimeDistribution', 'analytics.getTimeDistribution')
  add('analytics.getDailyActivity', 'analytics.getDailyActivity')
  add('analytics.getWordFrequency', 'analytics.getWordFrequency')
  add('analytics.getExcludeCandidates', 'analytics.getExcludeCandidates')

  add('annualReport.getAvailableYears', 'annualReport.getAvailableYears')
  add('annualReport.generateReport:2025', 'annualReport.generateReport', 2025)
  add('annualReport.generateReport:2023', 'annualReport.generateReport', 2023)
  add('dualReport.generateReport', 'dualReport.generateReport', chats[0], 2025)
  add('analytics.getSelfSentDailyDistribution', 'analytics.getSelfSentDailyDistribution')
  add('groupAnalytics.getGroupMemberAnalytics', 'groupAnalytics.getGroupMemberAnalytics', group, chats[0])
  add('groupAnalytics.getGroupMemberMessages', 'groupAnalytics.getGroupMemberMessages', group, chats[0], {})
  for (const chat of chats) {
    add(`chat.getMessageByIdentity:${chat}`, 'chat.getMessageByIdentity', { sessionId: chat, localId: 2, ts: 0, idKind: 'local' })
  }

  add('sns.getSnsUsernames', 'sns.getSnsUsernames')
  add('sns.getTimeline', 'sns.getTimeline', 20, 0)
  add('sns.getExportStats', 'sns.getExportStats')
  add('sns.checkBlockDeleteTrigger', 'sns.checkBlockDeleteTrigger')

  void contacts
  return calls
}
