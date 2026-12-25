/**
 * 会话分类：主进程与界面共用同一份判断。
 *
 * 规则从严：只有 `…@chatroom` 是群聊；公众号、服务号、客服与系统通知一律归为
 * official，不算群聊也不算私聊；其余才是真实联系人。
 */
export type SessionKind = 'group' | 'private' | 'official'

const SERVICE_PREFIXES = [
  'gh_', 'mp_', 'service_', 'weixinguanhaozhushou', 'qqmail', 'fmessage', 'medianote', 'floatbottle', 'newsapp',
  'brandsessionholder', 'brandservicesessionholder', 'brandprivatemsg', 'notifymessage', 'notification_messages',
  'opencustomerservicemsg', 'userexperience_alarm', 'helper_folders', '@helper_folders', '@placeholder', 'placeholder_foldgroup',
]

export function sessionKindOf(username: unknown): SessionKind {
  const id = String(username ?? '').trim().toLowerCase()
  if (/^[^@\s]+@chatroom$/.test(id)) return 'group'
  if (id === 'weixin' || id.endsWith('@kefu.openim') || id.endsWith('@hardcode') || SERVICE_PREFIXES.some((prefix) => id.startsWith(prefix))) return 'official'
  return 'private'
}

export const isGroupSession = (username: unknown) => sessionKindOf(username) === 'group'
export const isOfficialSession = (username: unknown) => sessionKindOf(username) === 'official'

/** 「全部」指真实的聊天，即私聊与群聊；公众号只在单独的分类中出现。 */
export const matchesSessionFilter = (username: unknown, filter: 'all' | SessionKind) => {
  const kind = sessionKindOf(username)
  return filter === 'all' ? kind !== 'official' : kind === filter
}
