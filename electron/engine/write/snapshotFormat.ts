import { closeSync, openSync, readSync, writeSync } from 'node:fs'

/**
 * Table snapshot files used by backup and restore (docs/engine/specs/snapshots.md).
 *
 * Line 1 is the magic `WEFLOW_SNAPSHOT_V1`, line 2 a JSON array of column
 * names, and each further line one row: tab-separated cells, each tagged with
 * its storage class.
 *
 * | Cell        | Value                                   |
 * |-------------|-----------------------------------------|
 * | `n`         | NULL (any unknown tag also reads as NULL)|
 * | `i:<int>`   | 64-bit integer, decimal                 |
 * | `f:<real>`  | REAL; `inf`, `-inf`, `nan` for non-finite values |
 * | `t:<b64>`   | TEXT, UTF-8 bytes in base64              |
 * | `b:<b64>`   | BLOB in base64                           |
 *
 * The magic keeps its 1.x spelling so that backups made by Weport 1.x restore
 * unchanged and backups made by v2 restore in 1.x.
 */
export const SNAPSHOT_MAGIC = 'WEFLOW_SNAPSHOT_V1'

export type Cell = null | bigint | number | string | Buffer

/** One decoded cell; `text` cells whose bytes are not valid UTF-8 stay as bytes with `rawText`. */
export interface DecodedCell {
  value: Cell
  rawText: boolean
}

export class MalformedCell extends Error {}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const INTEGER = /^[+-]?\d+$/
const utf8 = new TextDecoder('utf-8', { fatal: true })

export function formatReal(value: number): string {
  if (Number.isNaN(value)) return 'nan'
  if (value === Infinity) return 'inf'
  if (value === -Infinity) return '-inf'
  if (Object.is(value, -0)) return '-0'
  // Shortest text that reads back as the same double (1.x printed 6 digits).
  return String(value)
}

export function parseReal(text: string): number {
  const lower = text.trim().toLowerCase()
  if (lower === 'inf' || lower === '+inf' || lower === 'infinity' || lower === '+infinity') return Infinity
  if (lower === '-inf' || lower === '-infinity') return -Infinity
  if (lower === 'nan') return Number.NaN
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/.test(lower)) throw new MalformedCell(`invalid real ${text}`)
  return Number(lower)
}

/** Encodes one value read with `CAST(text AS BLOB)` semantics: TEXT arrives as bytes plus a flag. */
export function encodeCell(value: Cell, isText = false): string {
  if (value === null || value === undefined) return 'n'
  if (typeof value === 'bigint') return `i:${value}`
  // Integers arrive as bigint (safe-integer mode), so a number is always REAL.
  if (typeof value === 'number') return `f:${formatReal(value)}`
  if (typeof value === 'string') return `t:${Buffer.from(value, 'utf8').toString('base64')}`
  return `${isText ? 't' : 'b'}:${Buffer.from(value).toString('base64')}`
}

function decodeBase64(text: string): Buffer | null {
  return BASE64.test(text) ? Buffer.from(text, 'base64') : null
}

export function decodeCell(cell: string): DecodedCell {
  const tag = cell.slice(0, 2)
  const body = cell.slice(2)
  switch (tag) {
    case 'i:':
      if (!INTEGER.test(body)) throw new MalformedCell(`invalid integer ${cell}`)
      return { value: BigInt.asIntN(64, BigInt(body)), rawText: false }
    case 'f:':
      return { value: parseReal(body), rawText: false }
    case 't:': {
      const bytes = decodeBase64(body)
      if (!bytes) return { value: null, rawText: false }
      try {
        return { value: utf8.decode(bytes), rawText: false }
      } catch {
        return { value: bytes, rawText: true }
      }
    }
    case 'b:': {
      return { value: decodeBase64(body), rawText: false }
    }
    default:
      return { value: null, rawText: false }
  }
}

/** Buffered writer of snapshot lines. */
export class SnapshotWriter {
  private parts: string[] = []
  private size = 0

  constructor(private readonly fd: number) {}

  static header(columns: string[]): string {
    return `${SNAPSHOT_MAGIC}\n${JSON.stringify(columns)}\n`
  }

  write(line: string): void {
    this.parts.push(line)
    this.size += line.length
    if (this.size >= 1 << 20) this.flush()
  }

  flush(): void {
    if (this.parts.length === 0) return
    writeSync(this.fd, this.parts.join(''))
    this.parts = []
    this.size = 0
  }
}

/**
 * Reads a file line by line without loading it whole. Lines end at `\n`; a
 * trailing `\r` is removed. Synchronous, so it can run inside a SQLite
 * transaction.
 */
export function* readLines(file: string, chunkSize = 4 << 20): Generator<string> {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(chunkSize)
    let carry: Buffer = Buffer.alloc(0)
    for (;;) {
      const read = readSync(fd, buffer, 0, chunkSize, null)
      if (read === 0) break
      let data = Buffer.concat([carry, buffer.subarray(0, read)])
      let start = 0
      for (let index = data.indexOf(10, start); index !== -1; index = data.indexOf(10, start)) {
        yield stripCr(data.toString('utf8', start, index))
        start = index + 1
      }
      carry = Buffer.from(data.subarray(start))
      data = Buffer.alloc(0)
    }
    if (carry.length > 0) yield stripCr(carry.toString('utf8'))
  } finally {
    closeSync(fd)
  }
}

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}
