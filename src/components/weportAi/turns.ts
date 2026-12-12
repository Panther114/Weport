type Message = {
  role: 'assistant' | 'user' | 'tool'
  createdAt: number
  timing?: { decodeMs: number; outputTokens: number }
}

export interface ResponseStats {
  tokens: number
  decodeMs: number
  elapsedMs: number
}

export function groupTurns<T extends Message>(messages: readonly T[], running: boolean) {
  type Turn = { prompt?: T; steps: T[]; stats?: ResponseStats }
  const turns: Turn[] = []
  for (const message of messages) {
    if (message.role === 'tool') continue
    if (message.role === 'user') turns.push({ prompt: message, steps: [] })
    else {
      if (!turns.length) turns.push({ steps: [] })
      turns[turns.length - 1].steps.push(message)
    }
  }
  for (const turn of turns) {
    const last = turn.steps[turn.steps.length - 1]
    if (!last || !turn.prompt || (running && turn === turns[turns.length - 1])) continue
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
