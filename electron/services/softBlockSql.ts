import { createHash } from 'node:crypto'

/**
 * A BEFORE INSERT trigger preserves the incoming row and rejects WeChat's
 * write. Session guards freeze previews. Unblocking restores the saved rows.
 *
 * Every identifier is quoted because real Msg_ tables contain characters that
 * are inconvenient in hand-written SQL, and all user identifiers are escaped
 * as SQL literals before they are embedded in DDL.
 */

export type SoftBlockSessionMode = 'direct' | 'group'

export interface SoftBlockTableColumn {
  name: string
  type?: string
}

export interface SoftBlockTriggerInput {
  targetUsername: string
  sessionId: string
  tableName: string
  columns: SoftBlockTableColumn[]
  name2IdTable: string
  name2IdColumn: string
  /** Rule creation time (seconds); the trigger and sweep never touch older messages. */
  blockedAtSec?: number
}

export interface SoftBlockSessionGuardInput {
  targetUsername: string
  sessionId: string
  mode: SoftBlockSessionMode
  sessionColumns: string[]
}

export interface SoftBlockCoverageItem {
  sessionId: string
  dbPath: string
  tableName: string
  mode: SoftBlockSessionMode
  targetLocalId: number
}

export interface SoftBlockApplyRequest {
  targetUsername: string
  sessionIds: string[]
  blockedAt?: number
}

export interface SoftBlockApplyResult {
  success: boolean
  targetUsername: string
  coverage?: SoftBlockCoverageItem[]
  capturedCount?: number
  sessionCount?: number
  groupCount?: number
  tableCount?: number
  installed?: boolean
  warnings?: string[]
  error?: string
}

export interface SoftBlockInspectRequest {
  targets: string[]
  sessionIds: string[]
  rules?: Record<string, { blockedAt?: number }>
  repair?: boolean
}

export interface SoftBlockStatus {
  targetUsername: string
  installed: boolean
  capturedCount: number
  tableCount: number
  sessionCount: number
  groupCount: number
  directCovered: boolean
  warnings: string[]
  error?: string
}

export interface SoftBlockInspectResult {
  success: boolean
  statuses?: SoftBlockStatus[]
  error?: string
}

export interface SoftBlockReadRequest {
  scope?: 'all' | 'private' | 'group'
  sessionId?: string
  targetUsername?: string
  offset: number
  limit: number
  startTime?: number
  endTime?: number
  serverId?: string
}

export interface SoftBlockReadResult {
  success: boolean
  nextOffset: number
  rows: Record<string, any>[]
  hasMore: boolean
  error?: string
}

export interface SoftBlockRemoveRequest {
  targetUsername: string
}

export interface SoftBlockRemoveResult {
  success: boolean
  targetUsername: string
  removedMessageTriggers?: number
  removedSessionTriggers?: number
  capturedCount?: number
  restoredCount?: number
  warnings?: string[]
  error?: string
}

export const SOFT_BLOCK_VAULT_PREFIX = '_weport_soft_block_vault_'
export const SOFT_BLOCK_INSERT_TRIGGER_PREFIX = '_weport_soft_block_insert_'
export const SOFT_BLOCK_SESSION_TRIGGER_PREFIX = '_weport_soft_block_session_'

/** Columns that make the chat list jump, show a new preview or raise unread. */
export const SESSION_PREVIEW_COLUMNS = [
  'summary',
  'unread_count',
  'sort_timestamp',
  'last_timestamp',
  'last_msg_locald_id',
  'last_msg_type',
  'last_msg_sub_type',
  'last_sender_display_name',
  'last_msg_ext_type',
] as const

export function quoteSqlIdentifier(value: string): string {
  return `"${String(value).replace(/"/g, '""')}"`
}

export function quoteSqlLiteral(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`
}

export function softBlockKey(value: string, length = 12): string {
  return createHash('sha1').update(String(value)).digest('hex').slice(0, length)
}

export function softBlockTargetKey(targetUsername: string): string {
  return softBlockKey(targetUsername, 12)
}

function triggerTableSuffix(tableName: string): string {
  const match = /^Msg_([0-9a-f]{32})$/i.exec(String(tableName || ''))
  if (match) return match[1].toLowerCase()
  return softBlockKey(tableName, 16)
}

export function softBlockVaultTableName(tableName: string): string {
  return `${SOFT_BLOCK_VAULT_PREFIX}${triggerTableSuffix(tableName)}`
}

export function softBlockVaultIndexName(tableName: string): string {
  return `${softBlockVaultTableName(tableName)}_lookup`
}

export function softBlockMessageTriggerName(targetUsername: string, tableName: string): string {
  return `${SOFT_BLOCK_INSERT_TRIGGER_PREFIX}${softBlockTargetKey(targetUsername)}_${triggerTableSuffix(tableName)}`
}

export function softBlockSessionTriggerNames(
  targetUsername: string,
  sessionId: string
): { insert: string; update: string } {
  const targetKey = softBlockTargetKey(targetUsername)
  const sessionKey = softBlockKey(sessionId, 10)
  return {
    insert: `${SOFT_BLOCK_SESSION_TRIGGER_PREFIX}ins_${targetKey}_${sessionKey}`,
    update: `${SOFT_BLOCK_SESSION_TRIGGER_PREFIX}upd_${targetKey}_${sessionKey}`,
  }
}

function safeColumnType(type: unknown): string {
  const normalized = String(type || '').trim()
  return /^[A-Za-z0-9_ ()]+$/.test(normalized) ? ` ${normalized}` : ''
}

export function normalizeTableColumns(columns: SoftBlockTableColumn[]): SoftBlockTableColumn[] {
  const seen = new Set<string>()
  const result: SoftBlockTableColumn[] = []
  for (const column of columns || []) {
    const name = String(column?.name || '').trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    result.push({ name, type: String(column?.type || '').trim() })
  }
  return result
}

export function validateMessageColumns(columns: SoftBlockTableColumn[]): string | null {
  const names = new Set(normalizeTableColumns(columns).map((column) => column.name))
  for (const required of ['local_id', ...IDENTITY_COLUMNS]) {
    if (!names.has(required)) return `消息表缺少 ${required} 列`
  }
  return null
}

/** Vault DDL. Meta columns are prefixed so they can never collide with WeChat's own columns. */
export function buildVaultStatements(
  tableName: string,
  columns: SoftBlockTableColumn[]
): string[] {
  const vault = quoteSqlIdentifier(softBlockVaultTableName(tableName))
  const index = quoteSqlIdentifier(softBlockVaultIndexName(tableName))
  const normalized = normalizeTableColumns(columns)
  const columnDefs = normalized.map(
    (column) => `${quoteSqlIdentifier(column.name)}${safeColumnType(column.type)}`
  )
  const hasLocalId = normalized.some((column) => column.name === 'local_id')
  const statements = [
    `CREATE TABLE IF NOT EXISTS ${vault} (` +
      `"_sb_uid" INTEGER PRIMARY KEY AUTOINCREMENT, ` +
      `"_sb_target" TEXT NOT NULL, ` +
      `"_sb_session" TEXT NOT NULL, ` +
      `"_sb_table" TEXT NOT NULL, ` +
      `"_sb_captured_at" INTEGER NOT NULL` +
      `${columnDefs.length ? ', ' + columnDefs.join(', ') : ''})`,
  ]
  // Deliberately not UNIQUE: a constraint error raised inside the trigger would
  // abort WeChat's own insert, e.g. when a deleted local_id is handed out again.
  if (hasLocalId) {
    statements.push(`CREATE INDEX IF NOT EXISTS ${index} ON ${vault} ("_sb_target", "_sb_table", "local_id")`)
  }
  return statements
}

/** Columns that identify one message independently of the local_id WeChat assigns. */
const IDENTITY_COLUMNS = ['server_id', 'local_type', 'create_time', 'real_sender_id', 'message_content']

function identityColumns(columns: SoftBlockTableColumn[]): string[] {
  const names = new Set(columns.map((column) => column.name))
  const found = IDENTITY_COLUMNS.filter((name) => names.has(name))
  return found.length === IDENTITY_COLUMNS.length ? found : ['local_id']
}

function sameMessage(columns: SoftBlockTableColumn[], left: string, right: string): string {
  return identityColumns(columns)
    .map((name) => `${left}.${quoteSqlIdentifier(name)} IS ${right}.${quoteSqlIdentifier(name)}`)
    .join(' AND ')
}

export function buildMessageTriggerSql(input: SoftBlockTriggerInput): string {
  const columns = normalizeTableColumns(input.columns)
  const table = quoteSqlIdentifier(input.tableName)
  const vault = quoteSqlIdentifier(softBlockVaultTableName(input.tableName))
  const trigger = quoteSqlIdentifier(softBlockMessageTriggerName(input.targetUsername, input.tableName))
  const name2Id = quoteSqlIdentifier(input.name2IdTable)
  const name2IdColumn = quoteSqlIdentifier(input.name2IdColumn)
  const target = quoteSqlLiteral(input.targetUsername)
  const session = quoteSqlLiteral(input.sessionId)
  const tableLiteral = quoteSqlLiteral(input.tableName)
  const insertColumns = [
    '"_sb_target"',
    '"_sb_session"',
    '"_sb_table"',
    '"_sb_captured_at"',
    ...columns.map((column) => quoteSqlIdentifier(column.name)),
  ]
  const insertValues = [
    target,
    session,
    tableLiteral,
    `CAST(strftime('%s','now') AS INTEGER)`,
    // A BEFORE trigger sees -1 for a local_id that has not been assigned yet.
    ...columns.map((column) => column.name === 'local_id'
      ? `NULLIF(NEW."local_id", -1)`
      : `NEW.${quoteSqlIdentifier(column.name)}`),
  ]
  // Anti-recall may re-insert a cached copy of a message with a new local_id, so
  // the vault is deduplicated on the message's stable identity.
  const duplicate = identityColumns(columns)
    .map((name) => `${quoteSqlIdentifier(name)} IS NEW.${quoteSqlIdentifier(name)}`)
    .join(' AND ')
  const insertStatement =
    `INSERT INTO ${vault} (${insertColumns.join(', ')}) SELECT ${insertValues.join(', ')} ` +
    `WHERE NOT EXISTS (SELECT 1 FROM ${vault} WHERE "_sb_target" = ${target} ` +
    `AND "_sb_table" = ${tableLiteral} AND ${duplicate})`
  // Match by the shard-local Name2Id rowid, evaluated when the trigger fires, so
  // a sender that reaches this shard later is still matched.
  const sender =
    `COALESCE(NEW."real_sender_id", 0) = (SELECT rowid FROM ${name2Id} WHERE ${name2IdColumn} = ${target})`
  // Strict mode must not reject old messages that anti-recall or a sync replays.
  const recent = input.blockedAtSec && columns.some((column) => column.name === 'create_time')
    ? ` AND COALESCE(NEW."create_time", 0) >= ${Math.floor(input.blockedAtSec)}`
    : ''
  return [
    `CREATE TRIGGER ${trigger}`,
    `BEFORE INSERT ON ${table}`,
    `FOR EACH ROW`,
    `WHEN ${sender}${recent}`,
    `BEGIN`,
    `${insertStatement};`,
    // FAIL preserves earlier changes in this statement unless the caller rolls back.
    `SELECT RAISE(FAIL, 'weport soft block');`,
    `END`,
  ].join(' ')
}

export interface SoftBlockSweepInput {
  targetUsername: string
  sessionId: string
  tableName: string
  columns: SoftBlockTableColumn[]
  senderRowId: number
  blockedAtSec: number
}

/**
 * Catch-up for messages that no trigger saw: a message table WeChat created just
 * now, or a trigger lost in a database repair. Only messages sent since the rule
 * was created are moved. Returns null when the layout cannot be filtered safely.
 */
export function buildSweepStatements(input: SoftBlockSweepInput): { count: string; statements: string[] } | null {
  const columns = normalizeTableColumns(input.columns)
  if (!columns.some((column) => column.name === 'create_time')) return null
  if (!(input.senderRowId > 0) || !(input.blockedAtSec > 0)) return null
  const table = quoteSqlIdentifier(input.tableName)
  const vault = quoteSqlIdentifier(softBlockVaultTableName(input.tableName))
  const target = quoteSqlLiteral(input.targetUsername)
  const tableLiteral = quoteSqlLiteral(input.tableName)
  const names = columns.map((column) => quoteSqlIdentifier(column.name))
  const filter = (alias: string) =>
    `${alias}."real_sender_id" = ${Math.floor(input.senderRowId)} ` +
    `AND ${alias}."create_time" >= ${Math.floor(input.blockedAtSec)}`
  const vaulted =
    `EXISTS (SELECT 1 FROM ${vault} AS v WHERE v."_sb_target" = ${target} ` +
    `AND v."_sb_table" = ${tableLiteral} AND ${sameMessage(columns, 'v', 'm')})`
  return {
    count: `SELECT COUNT(*) AS n FROM ${table} AS m WHERE ${filter('m')}`,
    statements: [
      `INSERT INTO ${vault} ("_sb_target", "_sb_session", "_sb_table", "_sb_captured_at", ${names.join(', ')}) ` +
        `SELECT ${target}, ${quoteSqlLiteral(input.sessionId)}, ${tableLiteral}, CAST(strftime('%s','now') AS INTEGER), ` +
        `${names.map((name) => `m.${name}`).join(', ')} FROM ${table} AS m WHERE ${filter('m')} AND NOT ${vaulted}`,
      `DELETE FROM ${table} AS m WHERE ${filter('m')} AND ${vaulted}`,
    ],
  }
}

function changedPreviewPredicate(sessionColumns: string[]): string {
  const available = new Set(sessionColumns.map((column) => String(column || '').trim()).filter(Boolean))
  const changed: string[] = []
  for (const column of SESSION_PREVIEW_COLUMNS) {
    if (!available.has(column)) continue
    if (column === 'unread_count') {
      // Opening a chat lowers unread_count; that is safe and must stay
      // allowed. Only an increase can advertise a newly arrived message.
      changed.push('COALESCE(NEW."unread_count", 0) > COALESCE(OLD."unread_count", 0)')
    } else {
      changed.push(`NEW.${quoteSqlIdentifier(column)} IS NOT OLD.${quoteSqlIdentifier(column)}`)
    }
  }
  if (changed.length > 0) return `(${changed.join(' OR ')})`
  // A SessionTable without any known preview columns is not a layout this
  // prototype understands; refuse to install a guard rather than blocking
  // every write blindly.
  return ''
}

export interface SoftBlockSessionStatements {
  insert: string
  update: string
  valid: boolean
  reason?: string
}

/**
 * SessionTable guards.
 *
 * Direct chats: WeChat 4 stores an empty last_msg_sender for both incoming and
 * outgoing private messages, so a DB trigger cannot tell whether a preview
 * update came from the blocked contact or from the account owner. We therefore
 * freeze preview/unread/timestamp fields for that row while allowing read-state
 * clean-up (unread decrease) and unrelated properties such as hide/draft.
 *
 * Groups: last_msg_sender carries the sender's wxid, so only the blocked
 * contact's preview bumps are rejected and every other member keeps updating
 * the chat normally.
 */
export function buildSessionGuardStatements(
  input: SoftBlockSessionGuardInput
): SoftBlockSessionStatements {
  const names = softBlockSessionTriggerNames(input.targetUsername, input.sessionId)
  const insertName = quoteSqlIdentifier(names.insert)
  const updateName = quoteSqlIdentifier(names.update)
  const session = quoteSqlLiteral(input.sessionId)
  const target = quoteSqlLiteral(input.targetUsername)
  const namesAvailable = input.sessionColumns.some((column) => column === 'username')
  const changedPreview = changedPreviewPredicate(input.sessionColumns)
  if (!namesAvailable) {
    return { insert: '', update: '', valid: false, reason: '会话表缺少 username 列' }
  }
  if (!changedPreview) {
    return { insert: '', update: '', valid: false, reason: '会话表缺少可识别的预览列' }
  }
  if (input.mode === 'direct') {
    // Block incoming rows and replacements of an existing row, but still let the
    // account owner create the row by starting the chat themselves.
    const incoming = input.sessionColumns.includes('unread_count')
      ? ` AND (COALESCE(NEW."unread_count", 0) > 0 OR EXISTS (SELECT 1 FROM "SessionTable" WHERE "username" = ${session}))`
      : ''
    return {
      valid: true,
      insert:
        `CREATE TRIGGER ${insertName} BEFORE INSERT ON "SessionTable" ` +
        `FOR EACH ROW WHEN NEW."username" = ${session}${incoming} ` +
        `BEGIN SELECT RAISE(IGNORE); END`,
      update:
        `CREATE TRIGGER ${updateName} BEFORE UPDATE ON "SessionTable" ` +
        `FOR EACH ROW WHEN NEW."username" = ${session} AND ${changedPreview} ` +
        `BEGIN SELECT RAISE(IGNORE); END`,
    }
  }
  return {
    valid: true,
    insert:
      `CREATE TRIGGER ${insertName} BEFORE INSERT ON "SessionTable" ` +
      `FOR EACH ROW WHEN NEW."username" = ${session} AND ` +
      `COALESCE(NEW."last_msg_sender", '') = ${target} ` +
      `BEGIN SELECT RAISE(IGNORE); END`,
    update:
      `CREATE TRIGGER ${updateName} BEFORE UPDATE ON "SessionTable" ` +
      `FOR EACH ROW WHEN NEW."username" = ${session} AND ` +
      `COALESCE(NEW."last_msg_sender", '') = ${target} AND ${changedPreview} ` +
      `BEGIN SELECT RAISE(IGNORE); END`,
  }
}

export interface SoftBlockRestoreStatements {
  /** Writes all vaulted messages back, including system messages. */
  insert: string
  /** Vaulted messages that are still missing from the live table. */
  missing: string
  /** Removes only the vault rows that are safely back. */
  purge: string
}

export function buildRestoreStatements(
  tableName: string,
  columns: SoftBlockTableColumn[],
  targetUsername: string
): SoftBlockRestoreStatements | null {
  const normalized = normalizeTableColumns(columns)
  if (validateMessageColumns(normalized)) return null
  const table = quoteSqlIdentifier(tableName)
  const vault = quoteSqlIdentifier(softBlockVaultTableName(tableName))
  const names = normalized.map((column) => quoteSqlIdentifier(column.name))
  // Reserve free original ids first. A rejected insert can reuse the same
  // explicit id repeatedly, or leave it unassigned until restoration.
  const localId = `CASE WHEN v."local_id" IS NULL OR EXISTS (SELECT 1 FROM ${table} AS t WHERE t."local_id" = v."local_id") ` +
    `OR EXISTS (SELECT 1 FROM ${vault} AS prior WHERE prior."_sb_target" = v."_sb_target" AND prior."_sb_table" = v."_sb_table" ` +
    `AND prior."local_id" = v."local_id" AND prior."_sb_uid" < v."_sb_uid") THEN NULL ELSE v."local_id" END`
  const values = normalized.map((column) => column.name === 'local_id' ? localId : `v.${quoteSqlIdentifier(column.name)}`)
  const scope = `v."_sb_target" = ${quoteSqlLiteral(targetUsername)} AND v."_sb_table" = ${quoteSqlLiteral(tableName)}`
  const present = `EXISTS (SELECT 1 FROM ${table} AS m WHERE ${sameMessage(normalized, 'm', 'v')})`
  return {
    insert:
      `INSERT OR IGNORE INTO ${table} (${names.join(', ')}) SELECT ${values.join(', ')} FROM ${vault} AS v ` +
      `WHERE ${scope} AND NOT ${present} ORDER BY (${localId}) IS NULL, v."_sb_uid" ASC`,
    missing: `SELECT COUNT(*) AS n FROM ${vault} AS v WHERE ${scope} AND NOT ${present}`,
    purge:
      `DELETE FROM ${vault} WHERE "_sb_target" = ${quoteSqlLiteral(targetUsername)} ` +
      `AND "_sb_table" = ${quoteSqlLiteral(tableName)} AND "_sb_uid" IN (SELECT v."_sb_uid" FROM ${vault} AS v ` +
      `WHERE ${scope} AND ${present})`,
  }
}

export function buildDropTriggerSql(name: string): string {
  return `DROP TRIGGER IF EXISTS ${quoteSqlIdentifier(name)}`
}

export function buildDropTableSql(name: string): string {
  return `DROP TABLE IF EXISTS ${quoteSqlIdentifier(name)}`
}

export interface SoftBlockStoreEntry {
  displayName?: string
  blockedAt: number
}

export type SoftBlockStore = Record<string, Record<string, SoftBlockStoreEntry>>

export function normalizeSoftBlockStore(raw: unknown): SoftBlockStore {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: SoftBlockStore = {}
  for (const [account, entries] of Object.entries(raw as Record<string, unknown>)) {
    if (!account || !entries || typeof entries !== 'object' || Array.isArray(entries)) continue
    const normalized: Record<string, SoftBlockStoreEntry> = {}
    for (const [target, entry] of Object.entries(entries as Record<string, unknown>)) {
      if (!target || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const value = entry as Record<string, unknown>
      const blockedAt = Number(value.blockedAt)
      normalized[target] = {
        displayName: typeof value.displayName === 'string' && value.displayName.trim() ? value.displayName.trim() : undefined,
        blockedAt: Number.isFinite(blockedAt) && blockedAt > 0 ? blockedAt : Date.now(),
      }
    }
    if (Object.keys(normalized).length > 0) result[account] = normalized
  }
  return result
}

export function softBlockTargetsForAccount(store: unknown, account: string): Array<{ targetUsername: string } & SoftBlockStoreEntry> {
  const entries = normalizeSoftBlockStore(store)[account] || {}
  return Object.entries(entries)
    .map(([targetUsername, entry]) => ({ targetUsername, ...entry }))
    .sort((left, right) => right.blockedAt - left.blockedAt)
}

export function withSoftBlockRule(
  store: unknown,
  account: string,
  targetUsername: string,
  entry: SoftBlockStoreEntry
): SoftBlockStore {
  const normalized = normalizeSoftBlockStore(store)
  return {
    ...normalized,
    [account]: {
      ...(normalized[account] || {}),
      [targetUsername]: entry,
    },
  }
}

export function withoutSoftBlockRule(store: unknown, account: string, targetUsername: string): SoftBlockStore {
  const normalized = normalizeSoftBlockStore(store)
  const current = normalized[account]
  if (!current || !(targetUsername in current)) return normalized
  const next = { ...current }
  delete next[targetUsername]
  const result = { ...normalized }
  if (Object.keys(next).length > 0) result[account] = next
  else delete result[account]
  return result
}
