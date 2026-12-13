/**
 * SQL for message anti-recall protection (docs/engine/specs/writes.md).
 *
 * WeChat handles a recall by deleting the original message row and inserting a
 * system notice (`local_type = 10000`) that carries the same `server_id`. Two
 * triggers per chat table turn that into "keep the message, add a marker":
 *
 * - the capture trigger copies every deleted, recent, non-system row into a
 *   cache table;
 * - the restore trigger intercepts a recall notice that has a cached original,
 *   puts the original row(s) back, appends a marker notice and drops the
 *   incoming notice.
 *
 * Object names are those used by Weport 1.x, so installations made by the
 * earlier engine are recognised, upgraded in place and removed.
 */

export const CACHE_TABLE = '_weflow_anti_revoke_deleted_cache'
export const CACHE_AGE_INDEX = 'weport_anti_recall_cache_age'
export const RECALL_MARKER = '对方尝试撤回此消息'
export const SYSTEM_TYPE = 10000
/** Captured rows older than this (deletion time) are purged. */
export const CACHE_RETENTION_SECONDS = 86_400
/** Only messages created within this window are captured; older ones cannot be recalled. */
export const CAPTURE_WINDOW_SECONDS = 3 * 86_400

/** Message columns kept in the cache, in WeChat 4.x table order. */
export const CACHED_COLUMNS = [
  'local_id', 'server_id', 'local_type', 'sort_seq', 'real_sender_id', 'create_time',
  'status', 'upload_status', 'download_status', 'server_seq', 'origin_source', 'source',
  'message_content', 'compress_content', 'packed_info_data', 'WCDB_CT_message_content', 'WCDB_CT_source',
] as const

const CACHE_COLUMN_TYPES: Record<string, string> = {
  source: 'TEXT', message_content: 'TEXT', compress_content: 'TEXT', packed_info_data: 'BLOB',
}

export const captureTriggerName = (table: string): string => `anti_revoke_capture_delete_${table}`
export const restoreTriggerName = (table: string): string => `anti_revoke_block_insert_${table}`

const TABLE_PATTERN = /^Msg_[0-9a-f]{32}$/

export function assertMessageTable(table: string): void {
  if (!TABLE_PATTERN.test(table)) throw new Error(`不是聊天消息表：${table}`)
}

const NOW = `CAST(strftime('%s', 'now') AS INTEGER)`

export function cacheTableSql(): string {
  const columns = CACHED_COLUMNS.map((name) => `${name} ${CACHE_COLUMN_TYPES[name] ?? 'INTEGER'}`)
  return `CREATE TABLE IF NOT EXISTS ${CACHE_TABLE} (id INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, ${columns.join(', ')}, deleted_at INTEGER)`
}

export function cacheIndexSql(): string {
  return `CREATE INDEX IF NOT EXISTS ${CACHE_AGE_INDEX} ON ${CACHE_TABLE} (tbl, deleted_at)`
}

/**
 * Capture trigger. `columns` are the cached columns present in both the chat
 * table and the cache table. Each capture first purges expired rows of the
 * same table (an indexed range delete), so the cache stays bounded.
 */
export function captureTriggerSql(table: string, columns: readonly string[]): string {
  assertMessageTable(table)
  const recentGuard = columns.includes('create_time')
    ? ` AND COALESCE(OLD.create_time, 0) >= ${NOW} - ${CAPTURE_WINDOW_SECONDS}`
    : ''
  return [
    `CREATE TRIGGER "${captureTriggerName(table)}" AFTER DELETE ON "${table}"`,
    `FOR EACH ROW WHEN COALESCE(OLD.local_type, 0) <> ${SYSTEM_TYPE}${recentGuard}`,
    'BEGIN',
    `  DELETE FROM ${CACHE_TABLE} WHERE tbl = '${table}' AND deleted_at < ${NOW} - ${CACHE_RETENTION_SECONDS};`,
    `  INSERT INTO ${CACHE_TABLE} (tbl, deleted_at, ${columns.join(', ')})`,
    `  VALUES ('${table}', ${NOW}, ${columns.map((name) => `OLD.${name}`).join(', ')});`,
    'END',
  ].join('\n')
}

/** Cached rows that belong to the incoming recall notice (matched on server_id, else local_id). */
function matchClause(table: string, alias: string): string {
  return `${alias}.tbl = '${table}' AND CASE WHEN COALESCE(NEW.server_id, 0) <> 0`
    + ` THEN ${alias}.server_id = NEW.server_id`
    + ` ELSE COALESCE(NEW.local_id, 0) <> 0 AND ${alias}.local_id = NEW.local_id END`
}

/** Value written back for one column of a restored row. */
function restoredValue(column: string): string {
  switch (column) {
    case 'server_id':
    case 'sort_seq':
    case 'real_sender_id':
    case 'create_time':
    case 'server_seq':
      return `COALESCE(c.${column}, NEW.${column}, 0)`
    case 'local_type':
      return 'COALESCE(c.local_type, 1)'
    case 'status':
      return 'COALESCE(c.status, 3)'
    case 'source':
    case 'message_content':
      return `COALESCE(c.${column}, '')`
    case 'compress_content':
    case 'packed_info_data':
    case 'WCDB_CT_message_content':
    case 'WCDB_CT_source':
      return `c.${column}`
    default:
      return `COALESCE(c.${column}, 0)`
  }
}

/** Value of one column of the marker notice. */
function markerValue(column: string): string {
  switch (column) {
    case 'server_id':
    case 'real_sender_id':
    case 'server_seq':
      return `COALESCE(NEW.${column}, 0)`
    case 'local_type':
      return String(SYSTEM_TYPE)
    case 'sort_seq':
    case 'create_time':
      return `COALESCE(NEW.${column}, 0) + 1`
    case 'status':
      return '4'
    case 'source':
      return `''`
    case 'message_content':
      return `'${RECALL_MARKER}'`
    case 'compress_content':
    case 'packed_info_data':
    case 'WCDB_CT_message_content':
    case 'WCDB_CT_source':
      return 'NULL'
    default:
      return '0'
  }
}

/**
 * Restore trigger. Restored rows get new `local_id` values (the column is
 * omitted), as in Weport 1.x; every cached row with the matching id is restored,
 * which keeps all physical rows when WeChat deleted several with one server id.
 */
export function restoreTriggerSql(table: string, columns: readonly string[]): string {
  assertMessageTable(table)
  const written = columns.filter((name) => name !== 'local_id')
  return [
    `CREATE TRIGGER "${restoreTriggerName(table)}" BEFORE INSERT ON "${table}"`,
    `FOR EACH ROW WHEN NEW.local_type = ${SYSTEM_TYPE}`,
    `  AND COALESCE(NEW.message_content, '') <> '${RECALL_MARKER}'`,
    `  AND EXISTS (SELECT 1 FROM ${CACHE_TABLE} AS c WHERE ${matchClause(table, 'c')})`,
    'BEGIN',
    `  INSERT INTO "${table}" (${written.join(', ')})`,
    `  SELECT ${written.map(restoredValue).join(', ')}`,
    `  FROM ${CACHE_TABLE} AS c WHERE ${matchClause(table, 'c')} ORDER BY c.id;`,
    `  DELETE FROM ${CACHE_TABLE} WHERE id IN (SELECT c.id FROM ${CACHE_TABLE} AS c WHERE ${matchClause(table, 'c')});`,
    `  INSERT INTO "${table}" (${written.join(', ')})`,
    `  VALUES (${written.map(markerValue).join(', ')});`,
    '  SELECT RAISE(IGNORE);',
    'END',
  ].join('\n')
}

export const SNS_TRIGGER = 'block_delete_SnsTimeLine'
export const SNS_TRIGGER_SQL = `CREATE TRIGGER ${SNS_TRIGGER} BEFORE DELETE ON SnsTimeLine BEGIN SELECT RAISE(IGNORE); END`

/** Compares trigger definitions ignoring whitespace layout. */
export function sameSql(a: string | null | undefined, b: string): boolean {
  const squash = (text: string) => text.replace(/\s+/g, ' ').trim()
  return typeof a === 'string' && squash(a) === squash(b)
}
