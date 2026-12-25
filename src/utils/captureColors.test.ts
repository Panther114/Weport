import { describe, expect, it } from 'vitest'
import { toRgb } from './captureColors'

describe('toRgb', () => {
  it('rewrites color(srgb) inside any value and keeps the rest', () => {
    expect(toRgb('color(srgb 1 0.5 0)')).toBe('rgb(255, 128, 0)')
    expect(toRgb('linear-gradient(165deg, color(srgb 0 0 1 / 0.24), rgb(1, 2, 3)), none'))
      .toBe('linear-gradient(165deg, rgba(0, 0, 255, 0.24), rgb(1, 2, 3)), none')
    expect(toRgb('rgb(1, 2, 3)')).toBe('rgb(1, 2, 3)')
  })
})
