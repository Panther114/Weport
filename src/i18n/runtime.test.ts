import { describe, expect, it } from 'vitest'
import { parsePattern } from './patterns'
import { normalizeLanguage, Translator } from './runtime'

describe('interface translation', () => {
  const translator = new Translator({
    strings: { 保存: 'Save', 已锁定: 'Locked', 今天: 'Today', '锁定这个聊天': 'Lock this chat' },
    patterns: {
      '已锁定 {0} 条消息。': '{0} messages locked.',
      '{0} 锁定': 'Locked on {0}',
      '{0} · {1}': '',
      '正在查看 {0} 这一天的消息': 'Showing messages from {0}',
    },
  })

  it('replaces exact strings and keeps surrounding whitespace', () => {
    expect(translator.translate('保存')).toBe('Save')
    expect(translator.translate('  保存 ')).toBe('  Save ')
    expect(translator.translate('Save')).toBeNull()
    expect(translator.translate('没有这条')).toBeNull()
  })

  it('fills templates and translates interpolated interface words', () => {
    expect(translator.translate('已锁定 3 条消息。')).toBe('3 messages locked.')
    expect(translator.translate('今天 锁定')).toBe('Locked on Today')
    expect(translator.translate('正在查看 2026-12-18 这一天的消息')).toBe('Showing messages from 2026-12-18')
  })

  it('ignores empty translations and placeholder-only templates', () => {
    expect(parsePattern('{0} · {1}', '{0} · {1}')).toBeNull()
    expect(parsePattern('共 {0} 条', '{1} total')).toBeNull()
    expect(translator.translate('甲 · 乙')).toBeNull()
  })

  it('falls back to Chinese for unknown language ids', () => {
    expect(normalizeLanguage('en')).toBe('en')
    expect(normalizeLanguage('xx')).toBe('zh-CN')
    expect(normalizeLanguage(undefined)).toBe('zh-CN')
  })
})

describe('composed labels and localized values', () => {
  const catalog = {
    strings: { 今天: 'Today' },
    patterns: { '已选 {0}': 'Selected: {0}', '已选 {0} 个': '{0} selected', '显示 {0} 个': 'showing {0}', '统计范围：{0} 至 {1}': 'Range: {0} to {1}', '每天 {0}': 'Daily at {0}', '{0} · 共 {1} 条': '{0} · {1} total' },
  }
  const en = new Translator(catalog, 'en')

  it('translates each label of a joined line instead of swallowing the rest as a placeholder', () => {
    expect(en.translate('已选 3 个 · 显示 8 个')).toBe('3 selected · showing 8')
    expect(en.translate('http://127.0.0.1:1 · 今天')).toBe('http://127.0.0.1:1 · Today')
    expect(en.translate('今天 · 共 5 条')).toBe('Today · 5 total')
    expect(en.translate('张三 · 李四')).toBeNull()
  })

  it('formats dates, clock times and 万 in the target language, also inside templates', () => {
    expect(en.translate('2022年3月14日')).toBe('Mar 14, 2022')
    expect(en.translate('12月23日 15:58')).toBe('Dec 23 15:58')
    expect(en.translate('2月29日')).toBe('Feb 29')
    expect(en.translate('4.8 万')).toBe('48K')
    expect(en.translate('每天 下午 8:15')?.replace(/\u202f/g, ' ')).toBe('Daily at 8:15 PM')
    expect(en.translate('上午 12:05')?.replace(/\u202f/g, ' ')).toBe('12:05 AM')
    expect(en.translate('统计范围：2022年3月14日 至 2026年12月24日')).toBe('Range: Mar 14, 2022 to Dec 24, 2026')
  })
})
