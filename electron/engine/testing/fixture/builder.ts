import Database from 'better-sqlite3-multiple-ciphers'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { createStatements, loadCensus, md5Hex, type SchemaCensus } from './schema'

/**
 * Synthetic WeChat 4.x account generator.
 *
 * It creates every database kind recorded in docs/engine/wechat-schema.json
 * with WeChat's own CREATE statements, encrypts each one with SQLCipher 4
 * settings and a public test key, and fills the core tables with invented
 * data described by a FixtureAccount. Everything here is made-up test data.
 */

export const FIXTURE_KEY = '6669787475726520746573742061636375756e74206b6579202d2d2d2d2d2d2d'

export interface FixtureContact {
  username: string
  nickName: string
  remark?: string
  alias?: string
  /** WeChat contact.local_type: 1 friend, 2 group chat, 3 group member who is not a friend, 0 other. */
  localType: number
}

export interface FixtureGroup {
  username: string
  owner: string
  members: string[]
}

export interface FixtureMessage {
  localId: number
  serverId: bigint | number
  /** Low 32 bits of local_type. */
  type: number
  /** App-message subtype, stored in the high 32 bits of local_type. */
  subType?: number
  createTime: number
  sender: string
  /** Content without the group sender prefix; the builder adds the prefix where WeChat does. */
  content: string
  compress?: boolean
  status?: number
  packedInfo?: Buffer
  source?: string
}

export interface FixtureChat {
  username: string
  /** Messages per message shard index. */
  shards: Record<number, FixtureMessage[]>
  unreadCount?: number
}

export interface FixtureVoice {
  chat: string
  localId: number
  serverId: bigint | number
  createTime: number
  data: Buffer
}

/** A row in one of the hardlink.db media tables. */
export interface FixtureHardlink {
  kind: 'image' | 'video' | 'file'
  md5: string
  fileName: string
  fileSize: number
  modifyTime: number
  dir1?: number
  dir2?: number
}

/** A Moments timeline post stored as a TimelineObject XML document. */
export interface FixtureMoment {
  tid: bigint | number
  userName: string
  content: string
}

export interface FixtureAccount {
  wxid: string
  /** Folder name suffix after the wxid, as WeChat adds it (four hex characters). */
  folderSuffix: string
  key: string
  contacts: FixtureContact[]
  groups: FixtureGroup[]
  chats: FixtureChat[]
  voices: FixtureVoice[]
  /** Optional media metadata rows for image, video and file messages. */
  hardlinks?: FixtureHardlink[]
  /** Optional Moments posts for sns.db. */
  moments?: FixtureMoment[]
  /** Number of newest messages per shard that stay in the uncheckpointed WAL. */
  walTail: number
}

export interface BuiltFixture {
  accountDir: string
  storageDir: string
  key: string
}

const MESSAGE_KIND = 'message/message_{n}.db'

function openEncrypted(file: string, key: string) {
  mkdirSync(dirname(file), { recursive: true })
  const db = new Database(file)
  db.pragma(`cipher='sqlcipher'`)
  db.pragma('legacy=4')
  db.pragma(`hexkey='${key}'`)
  db.pragma('journal_mode=WAL')
  return db
}

function applySchema(db: Database.Database, census: SchemaCensus, kind: string, hashed: Record<string, string[]> = {}) {
  for (const statement of createStatements(census, kind, hashed)) db.exec(statement)
}

const fileFor = (storageDir: string, kind: string, shard = 0) => join(storageDir, ...kind.replace('{n}', String(shard)).split('/'))

function localType(message: FixtureMessage): bigint {
  return (BigInt(message.subType ?? 0) << 32n) | BigInt(message.type >>> 0)
}

const HARDLINK_TABLE: Record<FixtureHardlink['kind'], string> = {
  image: 'image_hardlink_info_v4',
  video: 'video_hardlink_info_v4',
  file: 'file_hardlink_info_v4',
}

/** The hardlink tables key media by a signed 64-bit integer derived hash next to the hex md5. */
function hardlinkHash(md5: string): bigint {
  return BigInt(`0x${md5.toLowerCase().replace(/[^0-9a-f]/g, '').padStart(16, '0').slice(0, 16)}`) & 0x7fffffffffffffffn
}

function messageRow(chat: string, message: FixtureMessage, senderId: number, owner: string) {
  const prefixed = chat.endsWith('@chatroom') && message.sender !== owner
    ? `${message.sender}:\n${message.content}`
    : message.content
  const compress = message.compress ?? message.type !== 1
  return {
    local_id: message.localId,
    server_id: BigInt(message.serverId),
    local_type: localType(message),
    sort_seq: BigInt(message.createTime) * 1000n + BigInt(message.localId % 1000),
    real_sender_id: senderId,
    create_time: message.createTime,
    status: message.status ?? (message.sender === owner ? 2 : 3),
    upload_status: 0,
    download_status: 0,
    server_seq: 0,
    origin_source: 0,
    source: message.source ?? '',
    message_content: compress ? zstdCompressSync(Buffer.from(prefixed, 'utf8')) : prefixed,
    compress_content: '',
    packed_info_data: message.packedInfo ?? Buffer.alloc(0),
    WCDB_CT_message_content: compress ? 4 : 0,
    WCDB_CT_source: 0,
  }
}

const FTS_TABLES = 2
const FTS_COLUMNS = 'acontent, message_local_id UNINDEXED, sort_seq UNINDEXED, local_type UNINDEXED, session_id UNINDEXED, sender_id UNINDEXED, create_time UNINDEXED'

/** Searchable text WeChat indexes for a message, or null when it indexes none. */
function ftsText(message: FixtureMessage): string | null {
  if (message.type === 1) return message.content
  if (message.type === 49) return /<title>([^<]*)<\/title>/.exec(message.content)?.[1] ?? null
  return null
}

/**
 * Writes `message_fts.db`. WeChat's FTS5 tables use its private MMFtsTokenizer,
 * which SQLite here cannot load, so the fixture declares `unicode61` (SQLite's
 * defensive mode forbids rewriting the schema afterwards). Readers use the
 * `_content` shadow tables, whose layout does not depend on the tokenizer.
 */
function buildMessageFts(staging: string, account: FixtureAccount): void {
  const db = openEncrypted(fileFor(staging, 'message/message_fts.db'), account.key)
  db.exec('CREATE TABLE name2id(username TEXT PRIMARY KEY)')
  for (let index = 0; index < FTS_TABLES; index += 1) {
    db.exec(`CREATE VIRTUAL TABLE message_fts_v4_${index} USING fts5(tokenize = 'unicode61', ${FTS_COLUMNS})`)
    db.exec(`CREATE TABLE message_fts_v4_aux_${index}(message_local_id INTEGER, sort_seq INTEGER, session_id INTEGER,
      CONSTRAINT sessionId_localId_sortseq PRIMARY KEY(session_id, message_local_id, sort_seq))`)
  }
  const addName = db.prepare('INSERT OR IGNORE INTO name2id(username) VALUES (?)')
  const idOf = (username: string): number => {
    addName.run(username)
    return (db.prepare('SELECT rowid AS id FROM name2id WHERE username = ?').get(username) as { id: number }).id
  }
  account.chats.forEach((chat, chatIndex) => {
    const table = `message_fts_v4_${chatIndex % FTS_TABLES}`
    const insert = db.prepare(`INSERT INTO ${table}(acontent, message_local_id, sort_seq, local_type, session_id, sender_id, create_time)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
    const aux = db.prepare(`INSERT INTO message_fts_v4_aux_${chatIndex % FTS_TABLES}(message_local_id, sort_seq, session_id) VALUES (?, ?, ?)`)
    for (const message of Object.values(chat.shards).flat()) {
      const text = ftsText(message)
      if (text === null) continue
      const row = messageRow(chat.username, message, 0, account.wxid)
      const session = idOf(chat.username)
      insert.run(text, message.localId, row.sort_seq, row.local_type, session, idOf(message.sender), message.createTime)
      aux.run(message.localId, row.sort_seq, session)
    }
  })
  db.close()
}

/** Builds the account under `rootDir/<wxid>_<suffix>/db_storage`. Existing content is replaced. */
export function buildFixtureAccount(rootDir: string, account: FixtureAccount, census = loadCensus()): BuiltFixture {
  const accountDir = join(rootDir, `${account.wxid}_${account.folderSuffix}`)
  const storageDir = join(accountDir, 'db_storage')
  rmSync(accountDir, { recursive: true, force: true })
  const staging = `${storageDir}.staging`
  rmSync(staging, { recursive: true, force: true })

  // Empty databases for every kind the census knows, so the account looks complete.
  for (const kind of Object.keys(census.databases)) {
    if (kind === MESSAGE_KIND || kind === 'message/media_{n}.db' || /_fts\.db$/.test(kind)) continue
    const db = openEncrypted(fileFor(staging, kind), account.key)
    applySchema(db, census, kind)
    db.close()
  }

  const everyone = [account.wxid, ...account.contacts.map((c) => c.username)]

  // contact.db
  {
    const db = openEncrypted(fileFor(staging, 'contact/contact.db'), account.key)
    const name2id = db.prepare('INSERT INTO name2id(username) VALUES (?)')
    for (const username of everyone) name2id.run(username)
    const idOf = (username: string) => (db.prepare('SELECT rowid AS id FROM name2id WHERE username = ?').get(username) as { id: number }).id
    const insert = db.prepare(`INSERT INTO contact(username, local_type, alias, encrypt_username, flag, delete_flag, verify_flag, remark,
      remark_quan_pin, remark_pin_yin_initial, nick_name, pin_yin_initial, quan_pin, big_head_url, small_head_url, head_img_md5,
      chat_room_notify, is_in_chat_room, description, extra_buffer, chat_room_type)
      VALUES (@username, @localType, @alias, '', 3, 0, 0, @remark, '', '', @nickName, '', '', '', '', '', 1, 0, '', X'', 0)`)
    insert.run({ username: account.wxid, localType: 1, alias: '', remark: '', nickName: 'Fixture Owner' })
    for (const contact of account.contacts) {
      insert.run({ username: contact.username, localType: contact.localType, alias: contact.alias ?? '', remark: contact.remark ?? '', nickName: contact.nickName })
    }
    for (const group of account.groups) {
      db.prepare('INSERT INTO chat_room(username, owner, ext_buffer) VALUES (?, ?, X\'\')').run(group.username, group.owner)
      for (const member of group.members) db.prepare('INSERT INTO chatroom_member(room_id, member_id) VALUES (?, ?)').run(idOf(group.username), idOf(member))
    }
    db.close()
  }

  // Hardlink metadata for image, video and file messages.
  if (account.hardlinks?.length) {
    const db = openEncrypted(fileFor(staging, 'hardlink/hardlink.db'), account.key)
    const inserts = (Object.keys(HARDLINK_TABLE) as FixtureHardlink['kind'][]).map((kind) => ({
      kind,
      statement: db.prepare(`INSERT INTO ${HARDLINK_TABLE[kind]}(md5_hash, md5, type, file_name, file_size, modify_time, dir1, dir2, extra_buffer)
        VALUES (?, ?, 0, ?, ?, ?, ?, ?, X'')`),
    }))
    for (const link of account.hardlinks) {
      const entry = inserts.find((candidate) => candidate.kind === link.kind)
      if (!entry) throw new Error(`Unknown hardlink kind ${link.kind}`)
      entry.statement.run(hardlinkHash(link.md5), link.md5.toLowerCase(), link.fileName, link.fileSize,
        link.modifyTime, link.dir1 ?? 0, link.dir2 ?? 0)
    }
    db.close()
  }

  // Message shards.
  const shardIndexes = [...new Set(account.chats.flatMap((chat) => Object.keys(chat.shards).map(Number)))].sort((a, b) => a - b)
  if (!shardIndexes.includes(0)) shardIndexes.unshift(0)
  const walConnections: Database.Database[] = []
  for (const shard of shardIndexes) {
    const chats = account.chats.filter((chat) => chat.shards[shard]?.length)
    const db = openEncrypted(fileFor(staging, MESSAGE_KIND, shard), account.key)
    applySchema(db, census, MESSAGE_KIND, { Msg_: chats.map((chat) => chat.username) })
    const name2id = db.prepare('INSERT OR IGNORE INTO Name2Id(user_name, is_session) VALUES (?, ?)')
    name2id.run(account.wxid, 0)
    for (const chat of chats) name2id.run(chat.username, 1)
    const idOf = (username: string) => {
      name2id.run(username, 0)
      return (db.prepare('SELECT rowid AS id FROM Name2Id WHERE user_name = ?').get(username) as { id: number }).id
    }
    const pending: Array<() => void> = []
    for (const chat of chats) {
      const table = `Msg_${md5Hex(chat.username)}`
      const insert = db.prepare(`INSERT INTO "${table}" (local_id, server_id, local_type, sort_seq, real_sender_id, create_time, status,
        upload_status, download_status, server_seq, origin_source, source, message_content, compress_content, packed_info_data,
        WCDB_CT_message_content, WCDB_CT_source) VALUES (@local_id, @server_id, @local_type, @sort_seq, @real_sender_id, @create_time,
        @status, @upload_status, @download_status, @server_seq, @origin_source, @source, @message_content, @compress_content,
        @packed_info_data, @WCDB_CT_message_content, @WCDB_CT_source)`)
      const sorted = [...chat.shards[shard]].sort((a, b) => a.createTime - b.createTime || a.localId - b.localId)
      const cut = Math.max(0, sorted.length - account.walTail)
      sorted.forEach((message, index) => {
        const row = () => insert.run(messageRow(chat.username, message, idOf(message.sender), account.wxid))
        if (index < cut) row()
        else pending.push(row)
      })
    }
    db.pragma('wal_checkpoint(TRUNCATE)')
    if (pending.length > 0) {
      // Newest rows stay in the WAL: checkpointing is disabled and the files are
      // copied below while this connection is still open.
      db.pragma('wal_autocheckpoint=0')
      for (const write of pending) write()
      walConnections.push(db)
    } else {
      db.close()
    }
  }

  // Full-text index (message/message_fts.db): text messages and app-message
  // titles, spread over two FTS tables as WeChat spreads chats over several.
  buildMessageFts(staging, account)

  // Sessions.
  {
    const db = openEncrypted(fileFor(staging, 'session/session.db'), account.key)
    const insert = db.prepare(`INSERT INTO SessionTable(username, type, unread_count, unread_first_msg_srv_id, unread_first_pat_msg_local_id,
      unread_first_pat_msg_sort_seq, is_hidden, summary, draft, status, last_timestamp, sort_timestamp, last_clear_unread_timestamp,
      last_msg_locald_id, last_msg_type, last_msg_sub_type, last_msg_sender, last_sender_display_name, last_msg_ext_type)
      VALUES (@username, 0, @unread, 0, 0, 0, 0, @summary, '', 0, @time, @time, 0, @localId, @type, @subType, @sender, '', 0)`)
    for (const chat of account.chats) {
      const all = Object.values(chat.shards).flat().sort((a, b) => b.createTime - a.createTime || b.localId - a.localId)
      const last = all[0]
      if (!last) continue
      insert.run({
        username: chat.username,
        unread: chat.unreadCount ?? 0,
        summary: last.type === 1 ? last.content : '',
        time: last.createTime,
        localId: last.localId,
        type: last.type,
        subType: last.subType ?? 0,
        sender: last.sender,
      })
    }
    db.close()
  }

  // Moments timeline.
  if (account.moments?.length) {
    const db = openEncrypted(fileFor(staging, 'sns/sns.db'), account.key)
    const insert = db.prepare('INSERT INTO SnsTimeLine(tid, user_name, content, pack_info_buf) VALUES (?, ?, ?, ?)')
    // Ids above 2^63 are stored as their signed 64-bit equivalent, as WeChat does.
    for (const moment of account.moments) insert.run(BigInt.asIntN(64, BigInt(moment.tid)), moment.userName, moment.content, '')
    db.close()
  }

  // Voice.
  if (account.voices.length > 0) {
    const db = openEncrypted(fileFor(staging, 'message/media_{n}.db', 0), account.key)
    applySchema(db, census, 'message/media_{n}.db')
    const name2id = db.prepare('INSERT OR IGNORE INTO Name2Id(user_name) VALUES (?)')
    for (const voice of account.voices) {
      name2id.run(voice.chat)
      const { id } = db.prepare('SELECT rowid AS id FROM Name2Id WHERE user_name = ?').get(voice.chat) as { id: number }
      db.prepare('INSERT INTO VoiceInfo(chat_name_id, create_time, local_id, svr_id, voice_data, data_index) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, voice.createTime, voice.localId, BigInt(voice.serverId), voice.data, '0')
    }
    db.close()
  } else {
    const db = openEncrypted(fileFor(staging, 'message/media_{n}.db', 0), account.key)
    applySchema(db, census, 'message/media_{n}.db')
    db.close()
  }

  // Move the staging tree into place; WAL-tail databases are copied with their -wal files.
  const copyTree = (from: string, to: string) => {
    mkdirSync(to, { recursive: true })
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const source = join(from, entry.name)
      const target = join(to, entry.name)
      if (entry.isDirectory()) copyTree(source, target)
      else if (existsSync(source)) copyFileSync(source, target)
    }
  }
  copyTree(staging, storageDir)
  for (const db of walConnections) db.close()
  rmSync(staging, { recursive: true, force: true })
  return { accountDir, storageDir, key: account.key }
}
