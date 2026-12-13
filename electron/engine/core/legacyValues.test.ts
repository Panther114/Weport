import { describe, expect, it } from 'vitest'
import { encodeLegacyRow, encodeLegacyValue, formatFixed6 } from './legacyValues'

describe('legacy value encoding', () => {
  it('matches the values observed from the legacy host', () => {
    expect(encodeLegacyValue(null)).toBe('')
    expect(encodeLegacyValue(new Uint8Array())).toBe('')
    expect(encodeLegacyValue(Buffer.from([0x00, 0xff]))).toBe('00ff')
    expect(encodeLegacyValue(Buffer.from('Hello'))).toBe('48656c6c6f')
    expect(encodeLegacyValue(9223372036854775807n)).toBe('9223372036854775807')
    expect(encodeLegacyValue(-1n)).toBe('-1')
    expect(encodeLegacyValue('tëxt')).toBe('tëxt')
    expect(encodeLegacyValue('')).toBe('')
  })

  it('prints REAL values like printf("%f")', () => {
    expect(formatFixed6(1.5)).toBe('1.500000')
    expect(formatFixed6(2)).toBe('2.000000')
    expect(formatFixed6(0.1)).toBe('0.100000')
    expect(formatFixed6(-0)).toBe('-0.000000')
    expect(formatFixed6(1e20)).toBe('100000000000000000000.000000')
    expect(formatFixed6(1e300).startsWith('1000000000000000052504760255204420248704468581108159154915854115511802457988908195786371375080447864043704443832883878176942523235360430575644792184786706982848387200926575803737830233794788090059368953234970799945081119038967640880074652742780142494579258788820056842838115669472196386865')).toBe(true)
  })

  it('sorts keys and keeps the last of duplicate columns', () => {
    expect(Object.keys(encodeLegacyRow(['z', 'a', 'm'], ['z', 'a', 'm']))).toEqual(['a', 'm', 'z'])
    expect(encodeLegacyRow(['a', 'a'], [1n, 2n])).toEqual({ a: '2' })
  })
})
