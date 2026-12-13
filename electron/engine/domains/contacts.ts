import type { EngineContext } from '../core/EngineCore'

/**
 * Contact and group requests of the v2 engine
 * (docs/engine/specs/contacts.md).
 *
 * The account's contact database holds one row per known chat or contact, the
 * `name2id` index that turns usernames into rowid values, and the
 * `chatroom_member` membership table. Group nicknames and chat-wide flags are
 * stored as protobuf buffers, so this module reads them field by field.
 */

/** Request-order preserved list without repeated values. */
function uniqueText(values: unknown): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of Array.isArray(values) ? values : []) {
    const text = String(value ?? '')
    if (seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

/** Trimmed, deduplicated, non-empty text list. */
function cleanNames(values: unknown): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of Array.isArray(values) ? values : []) {
    const text = String(value ?? '').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

/** Splits a parameter list into groups small enough for one `IN (...)` clause. */
function chunks(values: string[], size = 500): string[][] {
  const parts: string[][] = []
  for (let index = 0; index < values.length; index += size) parts.push(values.slice(index, index + size))
  return parts
}

function placeholders(count: number): string {
  return new Array(count).fill('?').join(', ')
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  return String(value)
}

function integerOf(value: unknown): number {
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) ? parsed : 0
}

function bytesOf(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value
  return null
}

function hasMask(value: unknown, mask: number): boolean {
  if (typeof value === 'bigint') return (value & BigInt(mask)) !== 0n
  if (typeof value === 'number' && Number.isFinite(value)) return (Math.trunc(value) & mask) !== 0
  return false
}

interface ProtoField {
  id: number
  wire: number
  number: bigint
  bytes?: Uint8Array
}

function readVarint(bytes: Uint8Array, offset: number): { value: bigint; next: number } | null {
  let value = 0n
  let shift = 0n
  let cursor = offset
  while (cursor < bytes.length) {
    const byte = bytes[cursor]
    value |= BigInt(byte & 0x7f) << shift
    cursor += 1
    if ((byte & 0x80) === 0) return { value, next: cursor }
    shift += 7n
    if (shift > 63n) return null
  }
  return null
}

/** Fields of one protobuf message, or null when the bytes are not a message. */
function protoFields(bytes: Uint8Array): ProtoField[] | null {
  const fields: ProtoField[] = []
  let offset = 0
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset)
    if (!key) return null
    const wire = Number(key.value & 0x07n)
    const id = Number(key.value >> 3n)
    if (id <= 0) return null
    offset = key.next
    if (wire === 0) {
      const value = readVarint(bytes, offset)
      if (!value) return null
      fields.push({ id, wire, number: value.value })
      offset = value.next
    } else if (wire === 1) {
      if (offset + 8 > bytes.length) return null
      fields.push({ id, wire, number: 0n })
      offset += 8
    } else if (wire === 2) {
      const length = readVarint(bytes, offset)
      if (!length) return null
      const start = length.next
      const end = start + Number(length.value)
      if (!Number.isSafeInteger(end) || end > bytes.length) return null
      fields.push({ id, wire, number: length.value, bytes: bytes.subarray(start, end) })
      offset = end
    } else if (wire === 5) {
      if (offset + 4 > bytes.length) return null
      fields.push({ id, wire, number: 0n })
      offset += 4
    } else {
      return null
    }
  }
  return fields
}

const MUTE_FIELD = 12
const FOLDED_MASK = 0x10000000

/** True when field 12 of the contact extension buffer is a non-zero varint. */
function mutedFromExtraBuffer(value: unknown): boolean {
  const bytes = bytesOf(value)
  if (!bytes || bytes.length === 0) return false
  const fields = protoFields(bytes)
  if (!fields) return false
  return fields.some((field) => field.id === MUTE_FIELD && field.wire === 0 && field.number !== 0n)
}

interface MemberEntry {
  username: string
  nickname: string
}

function memberEntryOf(bytes: Uint8Array): MemberEntry | null {
  const fields = protoFields(bytes)
  if (!fields) return null
  let username = ''
  let nickname = ''
  for (const field of fields) {
    if (field.wire !== 2 || !field.bytes) continue
    if (field.id === 1) username = Buffer.from(field.bytes).toString('utf8')
    else if (field.id === 2) nickname = Buffer.from(field.bytes).toString('utf8')
  }
  if (!username || !nickname) return null
  return { username, nickname }
}

/** Group nicknames: repeated field 1 of the chat-room extension buffer. */
function groupNicknamesFromExtBuffer(value: unknown): Record<string, string> {
  const bytes = bytesOf(value)
  const nicknames: Record<string, string> = {}
  if (!bytes || bytes.length === 0) return nicknames
  const fields = protoFields(bytes)
  if (!fields) return nicknames
  for (const field of fields) {
    if (field.wire !== 2 || !field.bytes) continue
    const entry = memberEntryOf(field.bytes)
    if (!entry) continue
    nicknames[entry.username] = entry.nickname
  }
  return nicknames
}

export interface ContactSummary {
  readonly remark: string
  readonly alias: string
  readonly nickName: string
  readonly username: string
}

export interface CompactContact {
  username: string
  user_name: string
  encrypt_username: string
  encrypt_user_name: string
  remark: string
  nick_name: string
  alias: string
  local_type: number
  flag: number
  quan_pin: string
  /** Hex of `contact.extra_buffer`; present only when the buffer is non-empty. */
  extra_buffer?: string
  /** Personal signature (extension field 4, trimmed); present only when non-empty. */
  signature?: string
}

export interface ContactState {
  isFolded: boolean
  isMuted: boolean
}

export interface ContactTypeCounts {
  readonly group: number
  readonly private: number
  readonly official: number
  readonly blocked: number
  readonly former_friend: number
}

export interface GroupMember {
  username: string
  avatarUrl: string
}

interface Envelope<T> {
  success: boolean
  error?: string
  contact?: T
  contacts?: T[]
  map?: Record<string, never> | Record<string, number> | Record<string, string> | Record<string, boolean> | Record<string, ContactState>
  rawKeys?: string[]
  counts?: ContactTypeCounts
  extBuffer?: string
  count?: number
  members?: GroupMember[]
  nicknames?: Record<string, string>
}

const COMPACT_SELECT = 'SELECT rowid AS list_index, username, remark, nick_name, alias, local_type, flag, quan_pin, extra_buffer FROM contact'
const COMPACT_FILTER = " WHERE username IS NOT NULL AND username <> ''"

const TYPE_COUNT_SQL = `SELECT
  SUM(CASE WHEN username LIKE '%@chatroom' THEN 1 ELSE 0 END) AS group_count,
  SUM(CASE WHEN username LIKE 'gh_%' AND local_type = 1 AND username <> ? THEN 1 ELSE 0 END) AS official_count,
  SUM(CASE WHEN username NOT LIKE '%@chatroom' AND username NOT LIKE 'gh_%' AND local_type = 1
        AND (COALESCE(flag, 0) & 8) = 0 AND username NOT IN (?, ?, ?, ?, ?) THEN 1 ELSE 0 END) AS private_count,
  SUM(CASE WHEN username NOT LIKE '%@chatroom' AND username NOT LIKE 'gh_%' AND (COALESCE(flag, 0) & 8) = 0
        AND ((local_type = 0 AND COALESCE(quan_pin, '') <> '')
          OR (local_type = 3 AND COALESCE(flag, 0) <> 4
            AND (COALESCE(quan_pin, '') <> '' OR COALESCE(alias, '') <> '' OR COALESCE(remark, '') <> '')))
      THEN 1 ELSE 0 END) AS former_friend_count,
  SUM(CASE WHEN username NOT LIKE '%@chatroom' AND username NOT LIKE 'gh_%' AND (COALESCE(flag, 0) & 8) = 8 THEN 1 ELSE 0 END) AS blocked_count
FROM contact WHERE username IS NOT NULL AND username <> ''`

const TYPE_COUNT_SPECIAL_ACCOUNTS = ['gh_f0a92aa7146c']
const TYPE_COUNT_IGNORED_NAMES = ['medianote', 'floatbottle', 'qmessage', 'qqmail', 'fmessage']
const GROUP_NAME_SEPARATOR = '、'
const GROUP_NAME_MEMBER_LIMIT = 8

export class ContactsDomain {
  constructor(private readonly ctx: EngineContext) {}

  // -------------------------------------------------------------- plumbing

  private contactDb(): string {
    return this.ctx.account().layout.contactDb
  }

  private headImageDb(): string {
    return this.ctx.account().layout.headImageDb
  }

  private query(file: string, sql: string, params: unknown[] = []): Record<string, unknown>[] {
    const statement = this.ctx.reader(file).prepare(sql)
    if (!statement.reader) return []
    return statement.all(...params) as Record<string, unknown>[]
  }

  private contactRowsByUsername(usernames: string[], columns: string, extra = ''): Record<string, unknown>[] {
    const rows: Record<string, unknown>[] = []
    for (const part of chunks(usernames)) {
      const sql = `SELECT ${columns} FROM contact WHERE username IN (${placeholders(part.length)})${extra}`
      rows.push(...this.query(this.contactDb(), sql, part))
    }
    return rows
  }

  /** Display name columns of the requested contacts; the username is the key. */
  private storedDisplayNames(usernames: string[]): Map<string, string> {
    const names = new Map<string, string>()
    for (const row of this.contactRowsByUsername(usernames, 'username, remark, nick_name, alias')) {
      const username = textOf(row.username)
      if (!username) continue
      const display = [row.remark, row.nick_name, row.alias]
        .map(textOf)
        .find((value) => value.length > 0)
      if (display !== undefined) names.set(username, display)
    }
    return names
  }

  /** Member usernames of one room in membership order, without nested rooms. */
  private memberUsernames(chatroomId: string, limit?: number): string[] {
    const rows = this.query(
      this.contactDb(),
      `SELECT n.username AS username FROM chatroom_member m
         JOIN name2id n ON m.member_id = n.rowid
        WHERE m.room_id = (SELECT rowid FROM name2id WHERE username = ?)
        ORDER BY m.member_id`,
      [chatroomId],
    )
    const usernames = rows.map((row) => textOf(row.username)).filter((name) => name && !name.endsWith('@chatroom'))
    return typeof limit === 'number' ? usernames.slice(0, limit) : usernames
  }

  /** Untitled groups are named after their first members, as WeChat shows them. */
  private defaultGroupNames(groupIds: string[]): Map<string, string> {
    const names = new Map<string, string>()
    if (groupIds.length === 0) return names
    const membersByGroup = new Map<string, string[]>()
    const requested = new Set<string>()
    for (const id of groupIds) {
      const members = this.memberUsernames(id, GROUP_NAME_MEMBER_LIMIT)
      membersByGroup.set(id, members)
      for (const member of members) requested.add(member)
    }
    const memberNames = this.storedDisplayNames([...requested])
    for (const id of groupIds) {
      const labels: string[] = []
      for (const member of membersByGroup.get(id) || []) {
        const name = memberNames.get(member) || ''
        if (name && name !== member) labels.push(name)
      }
      if (labels.length > 0) names.set(id, labels.join(GROUP_NAME_SEPARATOR))
    }
    return names
  }

  // -------------------------------------------------------------- contacts

  async getContact(username: string): Promise<Envelope<Partial<ContactSummary>>> {
    return this.ctx.guard(() => {
      const [row] = this.query(
        this.contactDb(),
        'SELECT username, alias, remark, nick_name FROM contact WHERE username = ? LIMIT 1',
        [String(username ?? '')],
      )
      if (!row) return { success: true, contact: {} }
      return {
        success: true,
        contact: {
          username: textOf(row.username),
          alias: textOf(row.alias),
          remark: textOf(row.remark),
          nickName: textOf(row.nick_name),
        },
      }
    })
  }

  async getContactStatus(usernames: string[]): Promise<Envelope<never>> {
    return this.ctx.guard(() => {
      const rawKeys = uniqueText(usernames)
      const rows = new Map<string, Record<string, unknown>>()
      for (const row of this.contactRowsByUsername(rawKeys, 'username, flag, extra_buffer')) {
        rows.set(textOf(row.username), row)
      }
      const map: Record<string, ContactState> = {}
      for (const key of rawKeys) {
        const row = rows.get(key)
        map[key] = {
          isFolded: row ? hasMask(row.flag, FOLDED_MASK) : false,
          isMuted: row ? mutedFromExtraBuffer(row.extra_buffer) : false,
        }
      }
      return { success: true, map, rawKeys }
    })
  }

  async getContactTypeCounts(): Promise<Envelope<never>> {
    return this.ctx.guard(() => {
      const [row] = this.query(this.contactDb(), TYPE_COUNT_SQL, [
        ...TYPE_COUNT_SPECIAL_ACCOUNTS,
        ...TYPE_COUNT_IGNORED_NAMES,
      ])
      return {
        success: true,
        counts: {
          private: integerOf(row?.private_count),
          group: integerOf(row?.group_count),
          official: integerOf(row?.official_count),
          former_friend: integerOf(row?.former_friend_count),
          blocked: integerOf(row?.blocked_count),
        },
      }
    })
  }

  async getContactsCompact(usernames: string[] = []): Promise<Envelope<CompactContact>> {
    return this.ctx.guard(() => {
      const requested = Array.isArray(usernames) ? usernames.map((value) => String(value ?? '')) : []
      const contacts: Array<CompactContact & { list_index: number }> = []
      if (requested.length === 0) {
        for (const row of this.query(this.contactDb(), `${COMPACT_SELECT}${COMPACT_FILTER} ORDER BY list_index`)) {
          contacts.push(compactContactOf(row))
        }
      } else {
        for (const part of chunks(requested)) {
          const sql = `${COMPACT_SELECT}${COMPACT_FILTER} AND username IN (${placeholders(part.length)}) ORDER BY list_index`
          for (const row of this.query(this.contactDb(), sql, part)) contacts.push(compactContactOf(row))
        }
        contacts.sort((left, right) => left.list_index - right.list_index)
      }
      return {
        success: true,
        contacts: contacts.map(({ list_index: _ignored, ...contact }) => contact),
      }
    })
  }

  async getContactAliasMap(usernames: string[]): Promise<Envelope<never>> {
    return this.ctx.guard(() => {
      const requested = uniqueText(usernames).filter(Boolean)
      const map: Record<string, string> = {}
      for (const row of this.contactRowsByUsername(requested, 'username, alias', " AND alias IS NOT NULL AND alias <> ''")) {
        map[textOf(row.username)] = textOf(row.alias)
      }
      return { success: true, map }
    })
  }

  async getContactFriendFlags(usernames: string[]): Promise<Envelope<never>> {
    return this.ctx.guard(() => {
      const requested = uniqueText(usernames).filter(Boolean)
      const types = new Map<string, number>()
      for (const row of this.contactRowsByUsername(requested, 'username, local_type')) {
        types.set(textOf(row.username), integerOf(row.local_type))
      }
      const map: Record<string, boolean> = {}
      for (const username of requested) map[username] = types.get(username) === 1
      return { success: true, map }
    })
  }

  async getDisplayNames(usernames: string[]): Promise<Envelope<never>> {
    return this.ctx.guard(() => {
      const requested = cleanNames(usernames)
      let stored: Map<string, string> | null = null
      try {
        stored = this.storedDisplayNames(requested)
      } catch {
        // Without a readable contact database every name resolves to itself,
        // which is what the legacy engine reported.
        stored = null
      }
      const map: Record<string, string> = {}
      for (const username of requested) {
        const display = stored?.get(username) || ''
        map[username] = display || username
      }
      if (stored) {
        const untitled = requested.filter((username) =>
          username.endsWith('@chatroom') && map[username] === username)
        for (const [group, name] of this.defaultGroupNames(untitled)) map[group] = name
      }
      return { success: true, map }
    })
  }

  async getAvatarUrls(usernames: string[]): Promise<Envelope<never>> {
    return this.ctx.guard(() => {
      const requested = cleanNames(usernames)
      const rows = new Map<string, Record<string, unknown>>()
      for (const row of this.contactRowsByUsername(requested, 'username, big_head_url, small_head_url')) {
        rows.set(textOf(row.username), row)
      }
      const map: Record<string, string> = {}
      for (const username of requested) {
        const row = rows.get(username)
        if (!row) continue
        const url = textOf(row.big_head_url) || textOf(row.small_head_url)
        if (url) map[username] = url
      }
      return { success: true, map }
    })
  }

  async getHeadImageBuffers(usernames: string[]): Promise<Envelope<never>> {
    return this.ctx.guard(() => {
      const requested = cleanNames(usernames)
      const map: Record<string, string> = {}
      for (const part of chunks(requested)) {
        const sql = `SELECT username, image_buffer FROM head_image WHERE username IN (${placeholders(part.length)})`
        for (const row of this.query(this.headImageDb(), sql, part)) {
          const bytes = bytesOf(row.image_buffer)
          const username = textOf(row.username)
          if (!username || !bytes || bytes.length === 0) continue
          map[username] = Buffer.from(bytes).toString('hex')
        }
      }
      return { success: true, map }
    })
  }

  // -------------------------------------------------------------- groups

  async getChatRoomExtBuffer(chatroomId: string): Promise<Envelope<never>> {
    return this.ctx.guard(() => {
      const [row] = this.query(
        this.contactDb(),
        'SELECT ext_buffer FROM chat_room WHERE username = ? LIMIT 1',
        [String(chatroomId ?? '')],
      )
      const bytes = bytesOf(row?.ext_buffer)
      if (!bytes || bytes.length === 0) return { success: true }
      return { success: true, extBuffer: Buffer.from(bytes).toString('hex') }
    })
  }

  async getGroupMemberCount(chatroomId: string): Promise<Envelope<never>> {
    return this.ctx.guard(() => {
      const [row] = this.query(
        this.contactDb(),
        `SELECT COUNT(*) AS member_count FROM chatroom_member
          WHERE room_id = (SELECT rowid FROM name2id WHERE username = ?)`,
        [String(chatroomId ?? '')],
      )
      return { success: true, count: integerOf(row?.member_count) }
    })
  }

  async getGroupMemberCounts(chatroomIds: string[]): Promise<Envelope<never>> {
    return this.ctx.guard(() => {
      const requested = uniqueText(chatroomIds).filter(Boolean)
      const map: Record<string, number> = {}
      for (const part of chunks(requested)) {
        const sql = `SELECT n.username AS username, COUNT(c.member_id) AS member_count
                       FROM name2id n LEFT JOIN chatroom_member c ON n.rowid = c.room_id
                      WHERE n.username IN (${placeholders(part.length)})
                      GROUP BY n.username`
        for (const row of this.query(this.contactDb(), sql, part)) {
          map[textOf(row.username)] = integerOf(row.member_count)
        }
      }
      return { success: true, map }
    })
  }

  async getGroupMembers(chatroomId: string): Promise<Envelope<GroupMember>> {
    return this.ctx.guard(() => {
      const rows = this.query(
        this.contactDb(),
        `SELECT n.username AS username, c.small_head_url AS small_head_url
           FROM chatroom_member m
           JOIN name2id n ON m.member_id = n.rowid
           LEFT JOIN contact c ON c.username = n.username
          WHERE m.room_id = (SELECT rowid FROM name2id WHERE username = ?)
          ORDER BY m.member_id`,
        [String(chatroomId ?? '')],
      )
      return {
        success: true,
        members: rows.map((row) => ({
          username: textOf(row.username),
          avatarUrl: textOf(row.small_head_url),
        })),
      }
    })
  }

  async getGroupNicknames(chatroomId: string): Promise<Envelope<never>> {
    return this.ctx.guard(() => {
      const [row] = this.query(
        this.contactDb(),
        'SELECT ext_buffer FROM chat_room WHERE username = ? LIMIT 1',
        [String(chatroomId ?? '')],
      )
      return { success: true, nicknames: groupNicknamesFromExtBuffer(row?.ext_buffer) }
    })
  }
}

/** One compact contact row in the order the legacy protocol listed the keys. */
function compactContactOf(row: Record<string, unknown>): CompactContact & { list_index: number } {
  const username = textOf(row.username)
  const contact: CompactContact & { list_index: number } = {
    list_index: integerOf(row.list_index),
    username,
    user_name: username,
    // Always empty in the compact list, as in the legacy engine (measured on a real profile).
    encrypt_username: '',
    encrypt_user_name: '',
    remark: textOf(row.remark),
    nick_name: textOf(row.nick_name),
    alias: textOf(row.alias),
    local_type: integerOf(row.local_type),
    flag: integerOf(row.flag),
    quan_pin: textOf(row.quan_pin),
  }
  const extra = bytesOf(row.extra_buffer)
  if (extra && extra.length > 0) {
    contact.extra_buffer = Buffer.from(extra).toString('hex')
    const signature = signatureFromExtraBuffer(extra)
    if (signature) contact.signature = signature
  }
  return contact
}

const SIGNATURE_FIELD = 4

/** Personal signature: length-delimited field 4 of the extension buffer, trimmed. */
function signatureFromExtraBuffer(bytes: Uint8Array): string {
  const field = protoFields(bytes)?.find((entry) => entry.id === SIGNATURE_FIELD && entry.wire === 2)
  return field?.bytes ? Buffer.from(field.bytes).toString('utf8').trim() : ''
}
