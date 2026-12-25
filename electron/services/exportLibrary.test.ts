import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearExportLibrary, listExportLibrary, readExportLog, writeExportLog } from './exportLibrary'

let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'weport-export-library-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })
const folder = (name: string) => { mkdirSync(join(root, name)); writeFileSync(join(root, name, 'a.txt'), 'x') }

describe('export library', () => {
  it('lists only the export folders that exist', () => {
    folder('HTML'); folder('photos')
    expect(listExportLibrary(root)).toEqual({ success: true, items: ['HTML'] })
    expect(listExportLibrary(' ').success).toBe(false)
  })

  it('deletes only confirmed items, never other folders', () => {
    folder('TXT'); folder('HTML'); folder('photos')
    expect(clearExportLibrary(root, ['TXT', 'photos', '../x'])).toEqual({ success: true, removed: ['TXT'], error: undefined })
    expect(existsSync(join(root, 'TXT'))).toBe(false)
    expect(existsSync(join(root, 'HTML', 'a.txt'))).toBe(true)
    expect(existsSync(join(root, 'photos', 'a.txt'))).toBe(true)
  })

  it('never removes a directory that merely shares the log file name', () => {
    folder('export_log.txt')
    expect(clearExportLibrary(root, ['export_log.txt']).success).toBe(false)
    expect(existsSync(join(root, 'export_log.txt', 'a.txt'))).toBe(true)
  })

  it('records every format and keeps entries written by older versions', () => {
    writeFileSync(join(root, 'export_log.txt'), 'TXT: 2026-01-02 03:04:05  ·  success=3  fail=0\r\nJSON: —\r\n')
    writeExportLog(root, 'HTML', '2026-12-24 10:00:00', 7, 0)
    expect(readExportLog(root).entries).toEqual([
      { folder: 'HTML', when: '2026-12-24 10:00:00', success: 7, fail: 0 },
      { folder: 'TXT', when: '2026-01-02 03:04:05', success: 3, fail: 0 },
    ])
    expect(readFileSync(join(root, 'export_log.txt'), 'utf8')).toMatch(/^JSON: —$/m)
  })
})
