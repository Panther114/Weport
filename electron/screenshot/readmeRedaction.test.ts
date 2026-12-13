import { describe, expect, it } from 'vitest'
import { buildRendererPrivacyScript, readmeReplacementTable, redactReadmeValue } from './readmeRedaction'

describe('README screenshot redaction', () => {
  const input = {
    sessions: [
      { username: '123456@chatroom', displayName: '我们的小群', summary: '张三: [图片]', type: 2 },
      { username: 'wxid_abc12345', displayName: '李明远', summary: '明天下午三点开会，记得带电脑', lastSenderDisplayName: 'Morgan' },
      { username: 'x1', displayName: '群聊', summary: '[链接] ' },
    ],
    tasks: [{ id: 't1', taskTitle: 'Garden Planning', note: 'Remember to bring the laptop tomorrow' }],
    rawContent: '<msg><appmsg><title>私人文章标题</title><des>一些描述</des><url>https://example.com/a</url></appmsg></msg>',
  }
  const out = redactReadmeValue(input) as any

  it('keeps identifiers, counts and type markers unchanged', () => {
    expect(out.sessions[0].username).toBe('123456@chatroom')
    expect(out.sessions[1].username).toBe('wxid_abc12345')
    expect(out.sessions[0].summary).toBe('[图片]')
    expect(out.sessions[2].summary).toBe('[链接] ')
    expect(out.sessions[2].displayName).toBe('群聊')
    expect(out.rawContent).toContain('https://example.com/a')
  })

  it('replaces names, titles and free text, including English text', () => {
    const serialized = JSON.stringify(out)
    for (const secret of ['我们的小群', '李明远', 'Morgan', '明天下午三点开会', 'Garden Planning', 'Remember to bring', '私人文章标题', '一些描述']) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('replaces word cloud entries with neutral words', () => {
    const cloud = redactReadmeValue({ items: [{ word: 'wtf', count: 9 }, { word: 'bro', count: 7 }] }) as any
    expect(JSON.stringify(cloud)).not.toMatch(/wtf|bro/)
    expect(cloud.items[0].count).toBe(9)
  })

  it('maps the same original to the same pseudonym across calls', () => {
    const again = redactReadmeValue({ displayName: '李明远' }) as any
    expect(again.displayName).toBe(out.sessions[1].displayName)
  })

  it('builds a fallback table and a renderer script that parses', () => {
    const table = readmeReplacementTable()
    expect(table.some(([original]) => original === 'Morgan')).toBe(true)
    expect(table.some(([original]) => original === '群聊')).toBe(false)
    expect(() => new Function('return ' + buildRendererPrivacyScript())).not.toThrow()
  })
})
