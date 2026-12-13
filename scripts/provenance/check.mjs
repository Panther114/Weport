#!/usr/bin/env node
// Provenance gate: measures how much tracked source still matches the WeFlow
// snapshot that Weport was adapted from.
//
// Method: every tracked source file is reduced to its significant lines
// (whitespace-normalised, at least 8 characters, not punctuation only). A line
// counts as matched when it belongs to a run of RUN_LENGTH consecutive
// significant lines that also occurs, in the same order, somewhere in the
// snapshot. Isolated common lines therefore never count; copied blocks do.
//
// Usage:
//   node scripts/provenance/check.mjs                 report only
//   node scripts/provenance/check.mjs --gate          fail on any regression
//   node scripts/provenance/check.mjs --json <file>   write the full report
//   node scripts/provenance/check.mjs --update-legacy rewrite legacy.json
//
// Gate rule: a file fails when it has matched lines and is neither allowlisted
// (allowlist.json, with a reason) nor listed in legacy.json, or when its
// matched-line count exceeds the count recorded in legacy.json. legacy.json is
// the shrinking list of not-yet-rewritten files; the MIT release requires it
// to contain only the user-owned key-acquisition files, and then none.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const SNAPSHOT = {
  repository: 'Panther114/WeFlow',
  commit: '642b0e21c62b5c93a3785bd2c6f2349d3470e47a',
}
const RUN_LENGTH = 4
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.cjs', '.mjs', '.jsx', '.css', '.scss', '.html', '.py'])
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-electron', 'release', '.git', '.ui-probe', 'cache', '.cache'])
const CACHE_DIR = join(ROOT, '.cache', 'provenance')

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function normalise(line) {
  return line.trim().replace(/\s+/g, ' ')
}

function isSignificant(line) {
  return line.length >= 8 && !/^[{}()[\];,]*$/.test(line)
}

function significantLines(text) {
  return text.split(/\r?\n/).map(normalise).filter(isSignificant)
}

function shingleKey(lines, start) {
  return createHash('sha1').update(lines.slice(start, start + RUN_LENGTH).join('\n')).digest('base64')
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (SOURCE_EXTENSIONS.has(extname(entry.name))) out.push(full)
  }
  return out
}

function ensureSnapshot() {
  const dir = join(CACHE_DIR, SNAPSHOT.commit)
  const marker = join(dir, '.complete')
  if (existsSync(marker)) return dir
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const archive = join(CACHE_DIR, `${SNAPSHOT.commit}.tar.gz`)
  if (!existsSync(archive)) {
    const url = `https://codeload.github.com/${SNAPSHOT.repository}/tar.gz/${SNAPSHOT.commit}`
    console.error(`[provenance] downloading snapshot ${SNAPSHOT.commit.slice(0, 7)}`)
    execFileSync('curl', ['-fsSL', '-o', archive, url], { stdio: 'inherit' })
  }
  // Relative paths: GNU tar on Windows reads "D:" as a remote host name.
  execFileSync('tar', ['-xzf', `${SNAPSHOT.commit}.tar.gz`, '-C', SNAPSHOT.commit, '--strip-components=1'], {
    cwd: CACHE_DIR,
    stdio: 'inherit',
  })
  writeFileSync(marker, new Date().toISOString())
  return dir
}

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 1 << 28 }).toString()
  return new Set(out.split('\0').filter(Boolean))
}

function loadJson(name, fallback) {
  const file = join(HERE, name)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback
}

function buildSnapshotIndex(snapshotDir) {
  const shingles = new Set()
  for (const file of walk(snapshotDir)) {
    const lines = significantLines(readFileSync(file, 'utf8'))
    for (let i = 0; i + RUN_LENGTH <= lines.length; i++) shingles.add(shingleKey(lines, i))
  }
  return shingles
}

function measure(shingles) {
  const tracked = trackedFiles()
  const rows = []
  for (const rel of tracked) {
    if (!SOURCE_EXTENSIONS.has(extname(rel))) continue
    if (rel.split('/').some((part) => SKIP_DIRS.has(part))) continue
    const full = join(ROOT, rel)
    if (!existsSync(full) || !statSync(full).isFile()) continue
    const raw = readFileSync(full, 'utf8')
    const lines = significantLines(raw)
    const covered = new Uint8Array(lines.length)
    for (let i = 0; i + RUN_LENGTH <= lines.length; i++) {
      if (shingles.has(shingleKey(lines, i))) covered.fill(1, i, i + RUN_LENGTH)
    }
    const matched = covered.reduce((sum, value) => sum + value, 0)
    if (matched > 0) {
      rows.push({
        file: rel,
        lines: raw.split(/\r?\n/).length,
        significant: lines.length,
        matched,
        percent: Math.round((matched / lines.length) * 1000) / 10,
      })
    }
  }
  rows.sort((a, b) => b.matched - a.matched)
  return rows
}

function main() {
  const snapshotDir = ensureSnapshot()
  const shingles = buildSnapshotIndex(snapshotDir)
  // --lines <file>: print the normalised lines of one file that match the
  // snapshot, grouped into runs, so they can be restructured.
  const linesOf = option('--lines')
  if (linesOf) {
    const lines = significantLines(readFileSync(join(ROOT, linesOf), 'utf8'))
    const covered = new Uint8Array(lines.length)
    for (let i = 0; i + RUN_LENGTH <= lines.length; i++) {
      if (shingles.has(shingleKey(lines, i))) covered.fill(1, i, i + RUN_LENGTH)
    }
    lines.forEach((line, i) => {
      if (covered[i]) console.log(`${covered[i - 1] ? '  ' : '--'} ${line}`)
    })
    return
  }
  const rows = measure(shingles)
  const allowlist = loadJson('allowlist.json', { files: {} })
  const legacy = loadJson('legacy.json', { files: {} })
  const userOwned = new Set(loadJson('user-owned.json', { files: [] }).files)

  if (flag('--update-legacy')) {
    const files = {}
    for (const row of rows) if (!allowlist.files[row.file]) files[row.file] = row.matched
    writeFileSync(join(HERE, 'legacy.json'), `${JSON.stringify({
      description: 'Files that still contain WeFlow-matching runs and have not been rewritten yet. Values are the matched significant-line counts; they may only decrease.',
      snapshot: SNAPSHOT,
      files,
    }, null, 2)}\n`)
    console.log(`[provenance] legacy.json now lists ${Object.keys(files).length} files`)
    return
  }

  const failures = []
  for (const row of rows) {
    if (allowlist.files[row.file]) continue
    const recorded = legacy.files[row.file]
    if (recorded === undefined) failures.push(`${row.file}: ${row.matched} matched lines in a file that is not in legacy.json`)
    else if (row.matched > recorded) failures.push(`${row.file}: matched lines grew from ${recorded} to ${row.matched}`)
  }

  const pending = rows.filter((row) => !allowlist.files[row.file])
  const pendingLines = pending.reduce((sum, row) => sum + row.matched, 0)
  const owned = pending.filter((row) => userOwned.has(row.file))
  const summary = {
    snapshot: SNAPSHOT,
    runLength: RUN_LENGTH,
    filesWithMatches: pending.length,
    matchedSignificantLines: pendingLines,
    userOwnedFiles: owned.length,
    userOwnedMatchedLines: owned.reduce((sum, row) => sum + row.matched, 0),
    allowlistedFiles: rows.length - pending.length,
  }
  const jsonPath = option('--json')
  if (jsonPath) writeFileSync(resolve(jsonPath), `${JSON.stringify({ summary, files: rows }, null, 2)}\n`)

  console.log(`[provenance] ${summary.filesWithMatches} files, ${summary.matchedSignificantLines} matched significant lines` +
    ` (user-owned: ${summary.userOwnedFiles} files, ${summary.userOwnedMatchedLines} lines; allowlisted: ${summary.allowlistedFiles})`)
  if (!flag('--quiet')) {
    for (const row of pending.slice(0, Number(option('--top') || 15))) {
      console.log(`  ${String(row.matched).padStart(6)}  ${String(row.percent).padStart(5)}%  ${row.file}${userOwned.has(row.file) ? '  [user-owned]' : ''}`)
    }
  }
  if (flag('--gate') && failures.length > 0) {
    console.error('[provenance] gate failed:')
    for (const failure of failures) console.error(`  ${failure}`)
    process.exitCode = 1
  } else if (flag('--gate')) {
    console.log('[provenance] gate passed')
  }
}

main()
