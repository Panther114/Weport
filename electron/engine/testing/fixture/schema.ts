import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** One object (table, index, trigger) recorded by scripts/engine/schema-census.mjs. */
export interface CensusObject {
  type: 'table' | 'index' | 'trigger' | 'view'
  name: string
  table: string
  sql: string | null
  instances: number
  columns?: Array<{ name: string; type: string; notNull: boolean; pk: number; default: string | null }>
}

export interface CensusDatabase {
  files: number
  journalMode: string
  pageSize: number
  objects: CensusObject[]
}

export interface SchemaCensus {
  wechatVersion: string
  databases: Record<string, CensusDatabase>
}

const CENSUS_PATH = join(__dirname, '..', '..', '..', '..', 'docs', 'engine', 'wechat-schema.json')

let cached: SchemaCensus | null = null

export function loadCensus(path = CENSUS_PATH): SchemaCensus {
  if (!cached || path !== CENSUS_PATH) {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as SchemaCensus
    if (path !== CENSUS_PATH) return parsed
    cached = parsed
  }
  return cached
}

export const md5Hex = (value: string): string => createHash('md5').update(value).digest('hex')

/** Legacy-engine objects that exist only in accounts that used Weport 1.x write features. */
const LEGACY_OBJECT = /(^_weflow_|^anti_revoke_|^block_delete_)/

/**
 * Returns the CREATE statements for a census database kind (for example
 * `message/message_{n}.db`). Objects named with `{md5}` are templates: they are
 * emitted once per value in `hashedNames`, keyed by their name prefix
 * (`Msg_`, `SolitaireFold_`, ...). Legacy engine objects are left out unless
 * `includeLegacy` is set.
 */
export function createStatements(
  census: SchemaCensus,
  kind: string,
  hashedNames: Record<string, string[]> = {},
  options: { includeLegacy?: boolean } = {},
): string[] {
  const database = census.databases[kind]
  if (!database) throw new Error(`Census has no database kind ${kind}`)
  const order = { table: 0, index: 1, view: 2, trigger: 3 } as const
  // Full-text tables use WeChat's own tokenizers, which a plain SQLite build does
  // not provide; they and their shadow tables are left out of fixtures.
  const virtualTables = database.objects
    .filter((object) => /^CREATE VIRTUAL TABLE/i.test(object.sql || ''))
    .map((object) => object.name)
  const isFullText = (object: CensusObject) =>
    virtualTables.some((name) => object.name === name || object.name.startsWith(`${name}_`) || object.table === name)
  const objects = [...database.objects]
    .filter((object) => object.sql)
    .filter((object) => !isFullText(object))
    .filter((object) => options.includeLegacy || !LEGACY_OBJECT.test(object.name))
    .sort((a, b) => order[a.type] - order[b.type])
  const statements: string[] = []
  for (const object of objects) {
    const sql = object.sql as string
    if (!sql.includes('{md5}')) {
      statements.push(sql)
      continue
    }
    const prefix = /([A-Za-z]+_)\{md5\}/.exec(object.table.includes('{md5}') ? object.table : object.name)?.[1]
    const names = (prefix && hashedNames[prefix]) || []
    for (const name of names) statements.push(sql.split('{md5}').join(md5Hex(name)))
  }
  return statements
}
