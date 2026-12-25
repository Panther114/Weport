/** Template entries: `{0}`, `{1}`… stand for the `${…}` parts of a source template literal. */
export interface CompiledPattern {
  regex: RegExp
  /** Characters of fixed text; longer patterns are tried first. */
  literalLength: number
  /** How many ` · ` separators the template itself contains. */
  separators: number
  render: (parts: string[]) => string
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function parsePattern(source: string, target: string): CompiledPattern | null {
  const pieces = source.split(/\{(\d+)\}/)
  // pieces: literal, index, literal, index, …, literal
  const order: number[] = []
  let regex = '^'
  let literalLength = 0
  for (let i = 0; i < pieces.length; i += 1) {
    if (i % 2 === 0) {
      const literal = pieces[i].replace(/\s+/g, ' ')
      literalLength += literal.trim().length
      regex += escapeRegex(literal).replace(/ /g, '\\s+')
    } else {
      order.push(Number(pieces[i]))
      // Lazy, but a placeholder must cover at least one character.
      regex += '([\\s\\S]+?)'
    }
  }
  regex += '$'
  // A template must carry Chinese text of its own; `{0} · {1}` would match anything.
  if (order.length === 0 || literalLength === 0 || !/[\u3400-\u9fff]/.test(source.replace(/\{\d+\}/g, ''))) return null
  // Placeholders used in the target must exist in the source.
  const used = [...target.matchAll(/\{(\d+)\}/g)].map((match) => Number(match[1]))
  if (used.some((index) => !order.includes(index))) return null
  let compiled: RegExp
  try { compiled = new RegExp(regex) } catch { return null }
  return {
    regex: compiled,
    literalLength,
    separators: source.split(' · ').length - 1,
    render: (parts) => target.replace(/\{(\d+)\}/g, (_, index) => {
      const position = order.indexOf(Number(index))
      return position >= 0 ? parts[position] ?? '' : ''
    }),
  }
}
