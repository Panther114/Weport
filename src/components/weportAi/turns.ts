import { answerSteps } from '../../../electron/services/ai/turnAnswer'

type Message = {
  role: 'assistant' | 'user' | 'tool'
  content: string
  toolCalls?: Array<{ name: string }>
  createdAt: number
  timing?: { decodeMs: number; outputTokens: number }
}

export interface ResponseStats {
  tokens: number
  decodeMs: number
  elapsedMs: number
}

export function groupTurns<T extends Message>(messages: readonly T[], running: boolean) {
  /** `answer`: steps whose text is shown in full; the rest of `steps` is process detail. */
  type Turn = { prompt?: T; steps: T[]; answer: T[]; stats?: ResponseStats }
  const turns: Turn[] = []
  for (const message of messages) {
    if (message.role === 'tool') continue
    if (message.role === 'user') turns.push({ prompt: message, steps: [], answer: [] })
    else {
      if (!turns.length) turns.push({ steps: [], answer: [] })
      turns[turns.length - 1].steps.push(message)
    }
  }
  for (const turn of turns) {
    const active = running && turn === turns[turns.length - 1]
    turn.answer = answerSteps(turn.steps, active)
    const last = turn.steps[turn.steps.length - 1]
    if (!last || !turn.prompt || active) continue
    let tokens = 0
    let decodeMs = 0
    for (const step of turn.steps) {
      if (!step.timing || step.timing.decodeMs < 0 || step.timing.outputTokens < 0) {
        tokens = 0
        break
      }
      tokens += step.timing.outputTokens
      decodeMs += step.timing.decodeMs
    }
    if (tokens > 0 && decodeMs > 0) {
      turn.stats = { tokens, decodeMs, elapsedMs: Math.max(0, last.createdAt - turn.prompt.createdAt) }
    }
  }
  return turns
}
