/**
 * Row encoding of the legacy engine-host protocol.
 *
 * Services written against the legacy host receive every column value as a
 * string. The v2 engine reproduces that encoding at the facade so callers do
 * not change; typed rows are available internally. Observed rules
 * (docs/engine/specs/host-protocol.md, "Value Encoding"):
 *
 * - NULL becomes the empty string;
 * - INTEGER becomes its decimal representation (64-bit exact);
 * - REAL is printed like C `printf("%f")`: fixed point, six decimals;
 * - TEXT is returned unchanged;
 * - BLOB becomes lowercase hexadecimal, even when the bytes are valid UTF-8;
 * - object keys are sorted; with duplicate column names the last one wins.
 */

export type SqlValue = null | bigint | number | string | Uint8Array

export function encodeLegacyValue(value: SqlValue | undefined): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') return formatFixed6(value)
  if (typeof value === 'string') return value
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')
}

/** `printf("%f")` for finite doubles, including magnitudes where toFixed switches to exponent form. */
export function formatFixed6(value: number): string {
  if (Number.isNaN(value)) return 'nan'
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf'
  const negative = value < 0 || Object.is(value, -0)
  const magnitude = Math.abs(value)
  // Above 2^53 every double is an integer, so the exact integer digits plus
  // ".000000" is what printf prints.
  const body = magnitude >= 1e21 ? `${BigInt(magnitude).toString()}.000000` : magnitude.toFixed(6)
  return negative ? `-${body}` : body
}

export function encodeLegacyRow(columns: readonly string[], values: readonly (SqlValue | undefined)[]): Record<string, string> {
  const byName = new Map<string, string>()
  for (let i = 0; i < columns.length; i += 1) byName.set(columns[i], encodeLegacyValue(values[i]))
  const row: Record<string, string> = {}
  for (const name of [...byName.keys()].sort()) row[name] = byName.get(name) as string
  return row
}
