import type { DecisionAnswer, DecisionQuestion } from './decisionClient'

export interface DecisionRow { sender: string; time: string; text: string }
export interface DecisionLabel { name: string; description: string }

export const MESSAGE_BATCH_SIZE = 40
const CONTEXT_ROWS = 4
const MAX_TEXT = 400
export const NO_LABEL = 'none'

/** 「[图片]」「[表情]」这类占位没有可判断的文字。 */
const PLACEHOLDER = /^\s*(\[[^\]\n]{1,16}\]\s*)+$/

export function judgeableText(message: { localType: number; parsedContent?: string }): string {
  if (message.localType === 10000 || message.localType === 10002) return ''
  const text = String(message.parsedContent || '').trim()
  return !text || PLACEHOLDER.test(text) ? '' : text
}

/** 每行一个类别，冒号后面是可选说明。 */
export function parseLabels(input: string): DecisionLabel[] {
  const labels: DecisionLabel[] = []
  for (const line of String(input || '').split(/\r?\n/)) {
    const [, name = '', description = ''] = /^([^:：]+)[:：]?(.*)$/.exec(line.trim()) || []
    const label = name.trim().slice(0, 30)
    if (label && !labels.some((item) => item.name === label)) labels.push({ name: label, description: description.trim().slice(0, 200) })
  }
  return labels.slice(0, 12)
}

const oneLine = (text: string) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT)}…` : flat
}

/**
 * 一次请求判断一批连续消息：每条消息对应一个独立问题，前面几条只作上下文。
 * 比逐条请求省去绝大部分重复输入。
 */
export function buildMessageRequest(sessionName: string, rows: DecisionRow[], context: DecisionRow[], task: { criterion?: string; labels?: DecisionLabel[] }): {
  state: string
  questions: Record<string, DecisionQuestion>
} {
  const line = (tag: string, row: DecisionRow) => `[${tag}] ${row.time} ${oneLine(row.sender)}: ${oneLine(row.text)}`
  const state = [
    `以下是微信会话「${oneLine(sessionName)}」中按时间排列的消息，每行开头的方括号是编号。`,
    ...context.slice(-CONTEXT_ROWS).map((row) => line('上文', row)),
    ...rows.map((row, index) => line(String(index + 1), row)),
  ].join('\n')
  const criteria = task.labels
    ? { ...Object.fromEntries(task.labels.map((label, index) => [`c${index + 1}`, label.description ? `${label.name}：${label.description}` : label.name])), [NO_LABEL]: '以上类别都不合适' }
    : null
  const questions = Object.fromEntries(rows.map((_row, index): [string, DecisionQuestion] => [`m${index + 1}`, criteria
    ? { type: 'choice', instructions: `消息 [${index + 1}] 最符合哪个类别？只归类这一条，其余消息仅作上下文。`, criteria }
    : { type: 'noul', instructions: `消息 [${index + 1}] 是否符合以下条件：${task.criterion}\n只判断这一条，其余消息仅作上下文。` }]))
  return { state, questions }
}

export function readMessageAnswer(answers: Record<string, DecisionAnswer>, index: number, labels?: DecisionLabel[]): { score: number; label?: string } | null {
  const answer = answers[`m${index + 1}`]
  if (!answer) return null
  if (!labels) return { score: answer.score }
  const position = /^c(\d+)$/.exec(answer.choice || '')
  return { score: answer.score, label: position ? labels[Number(position[1]) - 1]?.name : undefined }
}
