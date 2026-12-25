import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const EXPORT_LOG_NAME = 'export_log.txt'
export const EXPORT_FORMAT_FOLDERS: Record<string, string> = {
  txt: 'TXT',
  json: 'JSON',
  'arkme-json': 'ARKME-JSON',
  html: 'HTML',
  markdown: 'MARKDOWN',
  excel: 'XLSX',
  sql: 'SQL',
  chatlab: 'CHATLAB',
  'chatlab-jsonl': 'CHATLAB-JSONL',
  weclone: 'WECLONE',
}

/** 每种格式最近一次成功导出，键为格式目录名（`TXT`、`HTML`…），值为日志里的原文。 */
function parseExportLog(path: string): Record<string, string> {
  const entries: Record<string, string> = {}
  try {
    const text = readFileSync(path, 'utf8')
    for (const raw of text.split(/\r?\n/)) {
      const match = /^([A-Z-]+):\s*(.+)$/.exec(raw.trim())
      if (!match || !Object.values(EXPORT_FORMAT_FOLDERS).includes(match[1])) continue
      const value = match[2].trim()
      if (value !== '—' && value.toLowerCase() !== 'never') entries[match[1]] = value
    }
  } catch {
    /* 不存在 */
  }
  return entries
}

export function writeExportLog(root: string, folder: string, when: string, success: number, fail: number) {
  const logPath = join(root, EXPORT_LOG_NAME)
  const entries = { ...parseExportLog(logPath), [folder]: `${when}  ·  success=${success}  fail=${fail}` }
  const folders = Array.from(new Set(Object.values(EXPORT_FORMAT_FOLDERS)))
  const body = [
    '# Weport export log',
    '# Last successful run times for each format (local time).',
    '# Files live under one subfolder per format; re-export overwrites same names.',
    '',
    // TXT / JSON 两行始终在（旧版本按固定两行读取），其余格式导出过才写。
    ...folders.filter((name) => entries[name] || name === 'TXT' || name === 'JSON').map((name) => `${name}: ${entries[name] || '—'}`),
    '',
  ].join('\n')
  try {
    writeFileSync(logPath, body, 'utf8')
  } catch (e) {
    console.warn('[Weport] 写入导出日志失败:', e)
  }
}

export function readExportLog(root: string) {
  const logPath = join(root, EXPORT_LOG_NAME)
  const entries = parseExportLog(logPath)
  return {
    path: logPath,
    entries: Object.entries(entries).map(([folder, summary]) => {
      const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)\s*·\s*success=(\d+)\s+fail=(\d+)/.exec(summary)
      return { folder, when: match?.[1] ?? summary, success: match ? Number(match[2]) : null, fail: match ? Number(match[3]) : null }
    }).sort((a, b) => b.when.localeCompare(a.when)),
    exists: existsSync(logPath),
  }
}

/** Weport 自己写出的格式目录与日志中，此刻确实存在于 `root` 的那些。 */
export function listExportLibrary(root: string): { success: boolean; items: string[]; error?: string } {
  if (!root.trim()) return { success: false, items: [], error: '未指定输出目录' }
  const names = [...new Set(Object.values(EXPORT_FORMAT_FOLDERS)), EXPORT_LOG_NAME]
  return { success: true, items: names.filter((name) => existsSync(join(root, name))) }
}

/** 只删除 `items` 中列出的条目：用户确认过什么就删什么，确认之后新出现的目录不会被带走。 */
export function clearExportLibrary(root: string, items: string[]): { success: boolean; removed: string[]; error?: string } {
  const present = listExportLibrary(root)
  if (!present.success) return { success: false, removed: [], error: present.error }
  const removed: string[] = []
  const errors: string[] = []
  for (const name of present.items.filter((item) => items.includes(item))) {
    try {
      // 日志只按文件删除：同名目录不是 Weport 写出的，rmSync 会报错而不是递归清掉它。
      rmSync(join(root, name), name === EXPORT_LOG_NAME ? { force: true } : { recursive: true, force: true })
      removed.push(name)
    } catch (e) {
      errors.push(`${name}：${String((e as Error)?.message || e)}`)
    }
  }
  return { success: errors.length === 0, removed, error: errors.join('；') || undefined }
}
