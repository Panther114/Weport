#!/usr/bin/env node
/**
 * Extracts every user-visible Chinese string from the renderer (and the main-process
 * messages that reach it) into `src/i18n/source.json`.
 *
 * The interface is written in Chinese and stays that way in the source. Other languages
 * are applied at runtime by `src/i18n/runtime.ts`, which replaces rendered text by exact
 * match (`strings`) or by template (`patterns`, where `{0}`… stand for `${…}` parts).
 * Translators edit `src/i18n/locales/<lang>.json`, which has the same two maps.
 *
 *   node scripts/i18n-extract.mjs           # rewrite source.json
 *   node scripts/i18n-extract.mjs --check   # exit 1 when a locale lacks any source entry
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { join } from 'node:path'
import ts from 'typescript'

const ROOT = process.cwd()
const CJK = /[\u3400-\u9fff]/
/** Main-process files whose labels and descriptions are shown as they are in the interface. */
const MAIN_PROCESS_LABELS = ['electron/services/ai/providerCatalog.ts', 'electron/services/connectors/todoistConnector.ts']
const files = execSync('git ls-files --cached --others --exclude-standard -- src', { encoding: 'utf8' })
  .split('\n')
  .filter((file) => /\.(tsx?|mts)$/.test(file) && !/\.test\.|\.d\.ts$|__tests__|\/screenshot\/|[Dd]emo|probe/i.test(file))
  .filter((file) => existsSync(join(ROOT, file)))
  .concat(MAIN_PROCESS_LABELS)

/** Electron files are scanned only for text that is returned to the renderer, not for logs. */
const isElectron = (file) => file.startsWith('electron/')

const strings = new Map()
const patterns = new Map()
const add = (map, text, file) => {
  const value = text.replace(/\s+/g, (space) => (space.includes('\n') ? ' ' : space)).trim()
  if (!value || !CJK.test(value) || value.length > 400) return
  // Code, prompts and markdown documents are not interface text.
  if (/=>|\bfunction\b|document\.|querySelector|^#|^\(\(\)|;\s*\w+\s*=|uniform |gl_/.test(value)) return
  if (!map.has(value)) map.set(value, file)
}

function insideIgnoredCall(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isCallExpression(parent)) {
      const callee = parent.expression.getText()
      if (/^console\.|^(log|logger|this\.log|debugLog|appendLog)\b|\.(debug|info|warn|trace)$/.test(callee)) return true
    }
    if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return true
    if (ts.isPropertyAssignment(parent) || ts.isFunctionLike(parent) || ts.isClassLike(parent)) {
      // keep walking: these are not reasons to skip
    }
  }
  return false
}

function templatePattern(node) {
  let text = node.head.text
  node.templateSpans.forEach((span, index) => { text += `{${index}}` + span.literal.text })
  return text
}

/** JSX text the way React renders it: lines trimmed, line breaks between words become one space. */
function jsxText(raw) {
  const lines = raw.split(/\r?\n/)
  return lines
    .map((line, index) => {
      let value = line.replace(/\t/g, ' ')
      if (index > 0) value = value.replace(/^ +/, '')
      if (index < lines.length - 1) value = value.replace(/ +$/, '')
      return value
    })
    .filter((line) => line.length > 0)
    .join(' ')
}

for (const file of files) {
  const source = ts.createSourceFile(file, readFileSync(join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const visit = (node) => {
    if (isElectron(file) && ts.isPropertyAssignment(node) && ts.isStringLiteral(node.initializer)
      && !/^(name|label|description|hint|placeholder)$/.test(node.name.getText())) return
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (CJK.test(node.text) && !insideIgnoredCall(node)) {
        if (!isElectron(file) || !/^\[|^\s*$/.test(node.text)) add(strings, node.text, file)
      }
    } else if (ts.isTemplateExpression(node)) {
      const pattern = templatePattern(node)
      if (CJK.test(pattern) && !insideIgnoredCall(node)) {
        add(patterns, pattern, file)
        // A template's literal pieces also appear on their own when a span is empty.
      }
    } else if (ts.isJsxText(node)) {
      const text = jsxText(node.text)
      if (CJK.test(text)) add(strings, text, file)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

// Patterns made only of a placeholder and punctuation would match anything; drop them.
for (const key of [...patterns.keys()]) {
  if (!CJK.test(key.replace(/\{\d+\}/g, ''))) patterns.delete(key)
}

const sortObject = (map) => Object.fromEntries([...map.keys()].sort().map((key) => [key, '']))
const out = { strings: sortObject(strings), patterns: sortObject(patterns) }
const target = join(ROOT, 'src', 'i18n', 'source.json')

if (process.argv.includes('--check')) {
  const localeDir = join(ROOT, 'src', 'i18n', 'locales')
  let missing = 0
  if (JSON.stringify(JSON.parse(readFileSync(target, 'utf8'))) !== JSON.stringify(out)) {
    console.error('Run node scripts/i18n-extract.mjs to update source.json')
    missing++
  }
  for (const lang of ['en', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de', 'ru']) {
    const name = lang + '.json'
    const locale = JSON.parse(readFileSync(join(localeDir, name), 'utf8'))
    const lack = [...Object.keys(out.strings).filter((k) => !locale.strings?.[k]), ...Object.keys(out.patterns).filter((k) => !locale.patterns?.[k])]
    const slots = value => (value.match(/\{\d+\}/g) || []).sort().join(',')
    for (const [key, value] of Object.entries(locale.patterns)) {
      if (slots(key) !== slots(value)) { console.error(name, 'placeholder mismatch', key); missing++ }
    }
    if (lack.length) { missing += lack.length; console.log(`${name}: ${lack.length} untranslated`) }
  }
  process.exit(missing ? 1 : 0)
}

writeFileSync(target, JSON.stringify(out, null, 1) + '\n')
console.log(`source.json: ${strings.size} strings, ${patterns.size} patterns from ${files.length} files`)
