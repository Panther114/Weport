import { describe, expect, it } from 'vitest'
import { answerSteps, latestAnswer, plainExcerpt } from './turnAnswer'

const step = (content: string, ...tools: string[]) => ({ role: 'assistant', content, toolCalls: tools.map(name => ({ name })) })
const long = 'I found three programme links shared in the group: https://example.edu/index.html (overview), https://example.edu/hci.html (programme introduction) and https://apply.example.edu/apply/ (application portal). '.repeat(2)
const pick = (steps: ReturnType<typeof step>[], running = false) => answerSteps(steps, running).map(item => steps.indexOf(item))

describe('visible answer of a turn', () => {
  it('keeps the full answer written beside a record card when the closing step only refers to it', () => {
    expect(pick([step('Let me search the group.', 'search_messages'), step('Let me read them.', 'read_session_messages'),
      step(long, 'display_chat_history'), step('The records are shown as a card; see the links above.')])).toEqual([2, 3])
  })
  it('keeps a short answer written beside a card, a note or a memory entry', () => {
    expect(pick([step('It is due Friday.', 'display_chat_history'), step('The source messages are shown above for reference.')])).toEqual([0, 1])
    expect(pick([step('The deadline is Friday.', 'write_note'), step('Saved.')])).toEqual([0, 1])
    expect(pick([step('Due Friday.', 'write_note'), step('The requested note has been saved successfully.')])).toEqual([0, 1])
    expect(pick([step(long, 'write_note', 'save_memory_claim'), step(long)])).toEqual([0, 1])
  })
  it('leaves narration and interim findings in the process details', () => {
    expect(pick([step('Let me save this first.', 'write_note'), step(long)])).toEqual([1])
    expect(pick([step(long, 'search_messages'), step(long + long)])).toEqual([1])
  })
  it('recovers an answer written beside an evidence call', () => {
    expect(pick([step(long, 'search_messages'), step('As above.')])).toEqual([0, 1])
  })
  it('falls back to the last text once a run ends without a closing step', () => {
    const steps = [step('Checking the group.', 'search_messages'), step('', 'read_session_messages')]
    expect(pick(steps, true)).toEqual([])
    expect(pick(steps)).toEqual([0])
    expect(pick([step('', 'search_messages')])).toEqual([])
  })
  it('reads only the latest turn for notes, notifications and the CLI', () => {
    const tool = { role: 'tool', content: 'raw result' }, user = { role: 'user', content: 'question' }
    expect(latestAnswer([user, step('Old answer.'), user, step('**Answer**', 'display_chat_history'), tool, step('See above.')])).toBe('**Answer**\n\nSee above.')
    expect(latestAnswer([user, step('Old answer.'), user])).toBe('')
  })
})

it('turns a Markdown answer into a readable notification line', () => {
  expect(plainExcerpt('## Due\n\n- **Essay**: Friday [source](weport-evidence:abc)\n- See [site](https://a.b/c)\n---\n`x`', 160)).toBe('Due Essay: Friday See site x')
  expect(plainExcerpt('a'.repeat(200), 10)).toBe('aaaaaaaaa…')
})
