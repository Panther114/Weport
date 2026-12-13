import { describe, expect, it } from 'vitest'
import { createEngine } from '../core/createEngine'
import { HOST_METHODS } from './dispatch'

describe('host method ownership', () => {
  it('gives every host method at most one implementation', () => {
    const engine = createEngine() as unknown as { domains: object[] }
    const targets = [engine, ...engine.domains]
    const owners = (name: string) => targets
      .filter((target) => typeof (target as Record<string, unknown>)[name] === 'function')
      .map((target) => target.constructor.name)
    const shared = [...HOST_METHODS].map((name) => [name, owners(name)] as const).filter(([, list]) => list.length > 1)
    expect(shared).toEqual([])
  })
})
