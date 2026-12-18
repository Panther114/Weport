#!/usr/bin/env node
/**
 * Splits `src/i18n/source.json` into numbered work files for translators and merges the
 * results back into `src/i18n/locales/<lang>.json`.
 *
 *   node scripts/i18n-work.mjs split <lang> [chunks=3]   # .i18n-work/<lang>.<n>.tsv (id<TAB>zh[<TAB>en])
 *   node scripts/i18n-work.mjs merge <lang>              # reads .i18n-work/<lang>.<n>.out.tsv (id<TAB>translation)
 *
 * Entries already translated in the locale file are not sent again. Work files are
 * scratch (gitignored) and can be deleted after merging.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const WORK = join(ROOT, '.i18n-work')
const source = JSON.parse(readFileSync(join(ROOT, 'src', 'i18n', 'source.json'), 'utf8'))
const [command, lang, chunkArg] = process.argv.slice(2)
if (!command || !lang) {
  console.error('usage: node scripts/i18n-work.mjs split|merge <lang> [chunks]')
  process.exit(2)
}
const localePath = join(ROOT, 'src', 'i18n', 'locales', `${lang}.json`)
const readLocale = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { strings: {}, patterns: {} })
const locale = readLocale(localePath)
const english = lang === 'en' ? null : readLocale(join(ROOT, 'src', 'i18n', 'locales', 'en.json'))

/** Stable ids: S<n> for strings, P<n> for templates, by sorted source order. */
const entries = [
  ...Object.keys(source.strings).map((zh, index) => ({ id: `S${index}`, kind: 'strings', zh })),
  ...Object.keys(source.patterns).map((zh, index) => ({ id: `P${index}`, kind: 'patterns', zh })),
].filter((entry) => !/\t/.test(entry.zh))

if (command === 'split') {
  mkdirSync(WORK, { recursive: true })
  const todo = entries.filter((entry) => !locale[entry.kind]?.[entry.zh])
  const chunks = Math.max(1, Number(chunkArg) || 3)
  const size = Math.ceil(todo.length / chunks)
  for (let i = 0; i < chunks; i += 1) {
    const part = todo.slice(i * size, (i + 1) * size)
    if (!part.length) continue
    const lines = part.map((entry) => {
      const en = english?.[entry.kind]?.[entry.zh]
      return en ? `${entry.id}\t${entry.zh}\t${en}` : `${entry.id}\t${entry.zh}`
    })
    writeFileSync(join(WORK, `${lang}.${i + 1}.tsv`), lines.join('\n') + '\n')
  }
  console.log(`${lang}: ${todo.length} entries in ${Math.min(chunks, Math.ceil(todo.length / size) || 0)} files`)
} else if (command === 'merge') {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const next = { strings: { ...(locale.strings || {}) }, patterns: { ...(locale.patterns || {}) } }
  let merged = 0
  const problems = []
  for (const file of readdirSync(WORK).filter((name) => name.startsWith(`${lang}.`) && name.endsWith('.out.tsv'))) {
    const input = join(WORK, file.replace(/\.out\.tsv$/, '.tsv'))
    const original = new Map(readFileSync(input, 'utf8').trimEnd().split(/\r?\n/).map(line => line.split('\t')))
    for (const line of readFileSync(join(WORK, file), 'utf8').split(/\r?\n/)) {
      const tab = line.indexOf('\t')
      if (tab < 0) continue
      const id = line.slice(0, tab).trim()
      const text = line.slice(tab + 1).trim()
      const entry = byId.get(id)
      if (!entry || !text || original.get(id) !== entry.zh) { problems.push(id + ': stale or invalid row'); continue }
      if (next[entry.kind][entry.zh]) continue
      const need = [...entry.zh.matchAll(/\{(\d+)\}/g)].map((m) => m[1]).sort().join(',')
      const have = [...text.matchAll(/\{(\d+)\}/g)].map((m) => m[1]).sort().join(',')
      if (entry.kind === 'patterns' && need !== have) { problems.push(`${id}: placeholders ${need} → ${have}`); continue }
      next[entry.kind][entry.zh] = text
      merged += 1
    }
  }
  const sort = (obj) => Object.fromEntries(Object.keys(obj).sort().map((key) => [key, obj[key]]))
  writeFileSync(localePath, JSON.stringify({ strings: sort(next.strings), patterns: sort(next.patterns) }, null, 1) + '\n')
  const missing = entries.filter((entry) => !next[entry.kind][entry.zh]).length
  console.log(`${lang}: merged ${merged}, missing ${missing}, rejected ${problems.length}`)
  if (problems.length) { console.error(problems.slice(0, 20).join('\n')); process.exitCode = 1 }
} else {
  console.error(`unknown command ${command}`)
  process.exit(2)
}
