import { expect, it } from 'vitest'
import { groupTurns } from './turns'

const prompt = { role: 'user' as const, content: 'q', createdAt: 100 }
const step = { role: 'assistant' as const, content: 'a', createdAt: 1100, timing: { outputTokens: 10, decodeMs: 500 } }
const tool = { role: 'tool' as const, content: 'r', createdAt: 3000 }
const answer = { ...step, createdAt: 5100, timing: { outputTokens: 150, decodeMs: 1500 } }

it('uses a single weighted decode rate per entire response, independent of tool time', () => {
  const turns = groupTurns([prompt, step, tool, answer, prompt, step], true)
  expect(turns[0].steps).toEqual([step, answer])
  expect(turns[0].stats).toEqual({ tokens: 160, decodeMs: 2000, elapsedMs: 5000 })
  expect(turns[1].stats).toBeUndefined()
  expect(groupTurns([prompt, step, prompt, answer], false).map(t => t.stats?.tokens)).toEqual([10, 150])
})
it('omits incomplete legacy metrics without hiding any transcript content', () => {
  const turns = groupTurns([prompt, { ...step, timing: undefined }, answer], false)
  expect(turns[0].stats).toBeUndefined()
  expect(turns[0].steps).toHaveLength(2)
})
