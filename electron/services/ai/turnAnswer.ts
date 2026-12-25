/**
 * Which text in a turn is the answer.
 *
 * A model may write its complete answer in the same step as a tool call (show the source
 * records, save a note) and close with "see above". Treating only the last step as the
 * answer hides the real one, so every surface that needs an answer uses this module.
 * Pure module: shared with the renderer.
 */

interface Step {
  role?: string
  content: string
  toolCalls?: Array<{ name: string }>
}

const DISPLAY_TOOL = 'display_chat_history'
/** Tools that deliver a result rather than gather evidence for one. */
const DELIVERY_TOOLS = new Set([DISPLAY_TOOL, 'write_note', 'save_memory_claim', 'create_connector_task'])
/** Longer than narration such as "Let me read those messages." */
const SUBSTANTIAL = 240

const hasCalls = (step: Step) => Boolean(step.toolCalls?.length)
/** CJK text carries about twice as much per character. */
const weight = (text: string) => text.length + (text.match(/[^\x00-\x7f]/g)?.length || 0)

/** Steps of one turn whose text belongs to the visible answer, in order. */
export function answerSteps<T extends Step>(steps: readonly T[], running = false): T[] {
  const texts = steps.map(step => String(step.content || '').trim())
  const last = steps.length - 1
  const closing = last >= 0 && !hasCalls(steps[last]) ? weight(texts[last]) : 0
  let trailing = true
  const selected = new Set<number>()
  for (let index = last; index >= 0; index -= 1) {
    const step = steps[index]
    if (!hasCalls(step)) {
      if (texts[index]) selected.add(index)
      continue
    }
    trailing = trailing && step.toolCalls!.every(call => DELIVERY_TOOLS.has(call.name))
    if (!texts[index]) continue
    const size = weight(texts[index])
    // Without a closing message the comparison is only meaningful once the run has ended.
    const outweighsClosing = (closing > 0 || !running) && size > closing
    if (step.toolCalls!.some(call => call.name === DISPLAY_TOOL)
      // A brief closing after a delivery ("Saved.") is an acknowledgement, whatever its length.
      || (trailing && (size >= SUBSTANTIAL || outweighsClosing || (closing > 0 && closing < SUBSTANTIAL)))
      || (size >= SUBSTANTIAL && outweighsClosing)) selected.add(index)
  }
  if (!selected.size && !running) {
    let fallback = last
    while (fallback >= 0 && !texts[fallback]) fallback -= 1
    if (fallback >= 0) selected.add(fallback)
  }
  return steps.filter((_, index) => selected.has(index))
}

/** Complete answer to the most recent user message. */
export function latestAnswer(messages: ReadonlyArray<Step & { role: string }>): string {
  let start = messages.length
  while (start > 0 && messages[start - 1].role !== 'user') start -= 1
  return answerSteps(messages.slice(start).filter(message => message.role === 'assistant'))
    .map(step => step.content.trim()).join('\n\n')
}

/** Markdown as one line of plain text, for surfaces that cannot render it. */
export function plainExcerpt(markdown: string, limit: number): string {
  const text = markdown.slice(0, limit * 20)
    .replace(/!?\[([^\]\n]*)\]\(weport-evidence:[^)\s]*\)/g, '')
    .replace(/!?\[([^\]\n]*)\]\([^)\s]*\)/g, '$1')
    .replace(/^\s*(?:#{1,6}|>|[-*+])\s+/gm, '')
    .replace(/^\s*(?:```.*|[-*_|:\s]{3,})$/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}
