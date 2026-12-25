import { describe, expect, it } from 'vitest'
import { matchesSessionFilter, sessionKindOf } from './sessionKind'

describe('sessionKindOf', () => {
  it('only a chatroom id is a group', () => {
    expect(sessionKindOf('12345678@chatroom')).toBe('group')
    for (const id of ['gh_301dd@chatroomx', '@chatroom', 'a@chatroom.b', 'chatroom']) expect(sessionKindOf(id)).not.toBe('group')
  })
  it('service, customer-service and system accounts are never chats', () => {
    for (const id of ['gh_301dd1', 'GH_abc', 'mp_x', 'weixin', 'weixinguanhaozhushou', 'brandprivatemsg@hardcode', 'x@kefu.openim', 'notifymessage', 'service_1']) {
      expect(sessionKindOf(id)).toBe('official')
      expect(matchesSessionFilter(id, 'all')).toBe(false)
      expect(matchesSessionFilter(id, 'official')).toBe(true)
    }
  })
  it('contacts stay private chats', () => {
    for (const id of ['wxid_abc', 'filehelper', 'barbara-sun', '2598@openim', 'weixin8812', 'fishrafaf']) expect(sessionKindOf(id)).toBe('private')
    expect(matchesSessionFilter('wxid_abc', 'all')).toBe(true)
  })
})
