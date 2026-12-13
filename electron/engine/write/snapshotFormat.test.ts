import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MalformedCell, decodeCell, encodeCell, formatReal, parseReal, readLines } from './snapshotFormat'

describe('snapshot cells', () => {
  it('encodes each storage class like Weport 1.x', () => {
    expect(encodeCell(null)).toBe('n')
    expect(encodeCell(-5n)).toBe('i:-5')
    expect(encodeCell('ok')).toBe('t:b2s=')
    expect(encodeCell('')).toBe('t:')
    expect(encodeCell(Buffer.from([0, 255]))).toBe('b:AP8=')
    expect(encodeCell(Buffer.from([0xff, 0xfe]), true)).toBe('t://4=')
  })

  it('prints REAL values with full precision', () => {
    expect(formatReal(1 / 3)).toBe('0.3333333333333333')
    expect(formatReal(123456789.123456789)).toBe('123456789.12345679')
    expect(formatReal(Infinity)).toBe('inf')
    expect(formatReal(-Infinity)).toBe('-inf')
    expect(formatReal(-0)).toBe('-0')
    for (const value of [0.1, 1e20, 1e-7, 1.7976931348623157e308, -2.5]) expect(parseReal(formatReal(value))).toBe(value)
  })

  it('reads the 6-digit values written by Weport 1.x', () => {
    expect(parseReal('1.23457e+08')).toBe(123457000)
    expect(parseReal('1e+20')).toBe(1e20)
    expect(parseReal('inf')).toBe(Infinity)
    expect(() => parseReal('abc')).toThrow(MalformedCell)
  })

  it('decodes cells and treats unknown tags as NULL', () => {
    expect(decodeCell('i:9223372036854775807').value).toBe(9223372036854775807n)
    expect(decodeCell('t:b2s=')).toEqual({ value: 'ok', rawText: false })
    expect(decodeCell('t://4=')).toEqual({ value: Buffer.from([0xff, 0xfe]), rawText: true })
    expect(decodeCell('b:AP8=').value).toEqual(Buffer.from([0, 255]))
    expect(decodeCell('t:@@@').value).toBeNull()
    for (const cell of ['n', 'N:', 'r:1.5', 'x:1', '']) expect(decodeCell(cell).value).toBeNull()
    expect(() => decodeCell('i:abc')).toThrow(MalformedCell)
    expect(() => decodeCell('i:')).toThrow(MalformedCell)
  })
})

describe('snapshot line reader', () => {
  it('splits lines across chunk boundaries and drops carriage returns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weport-snapshot-lines-'))
    try {
      const file = join(dir, 'lines.txt')
      writeFileSync(file, 'first\r\nsecond line\n\nlast-without-newline')
      expect([...readLines(file, 4)]).toEqual(['first', 'second line', '', 'last-without-newline'])
      writeFileSync(file, 'é\nü\n')
      expect([...readLines(file, 1)]).toEqual(['é', 'ü'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
