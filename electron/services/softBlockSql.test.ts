import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  buildMessageTriggerSql,
  buildRestoreStatements,
  buildSessionGuardStatements,
  buildSweepStatements,
  buildVaultStatements,
  normalizeSoftBlockStore,
  softBlockMessageTriggerName,
  softBlockSessionTriggerNames,
  softBlockTargetsForAccount,
  softBlockVaultTableName,
  withSoftBlockRule,
  withoutSoftBlockRule,
  type SoftBlockTableColumn,
} from './softBlockSql'

const TARGET = 'wxid_target'
const OTHER = 'wxid_other'
const ME = 'wxid_me'
const TABLE = `Msg_${'a'.repeat(32)}`
const TARGET_LOCAL_ID = 2
const OTHER_LOCAL_ID = 3
const ME_LOCAL_ID = 1

const MSG_COLUMNS: SoftBlockTableColumn[] = [
  { name: 'local_id', type: 'INTEGER' },
  { name: 'server_id', type: 'INTEGER' },
  { name: 'local_type', type: 'INTEGER' },
  { name: 'sort_seq', type: 'INTEGER' },
  { name: 'real_sender_id', type: 'INTEGER' },
  { name: 'create_time', type: 'INTEGER' },
  { name: 'status', type: 'INTEGER' },
  { name: 'upload_status', type: 'INTEGER' },
  { name: 'download_status', type: 'INTEGER' },
  { name: 'server_seq', type: 'INTEGER' },
  { name: 'origin_source', type: 'INTEGER' },
  { name: 'source', type: 'TEXT' },
  { name: 'message_content', type: 'TEXT' },
  { name: 'compress_content', type: 'TEXT' },
  { name: 'packed_info_data', type: 'BLOB' },
  { name: 'WCDB_CT_message_content', type: 'INTEGER' },
  { name: 'WCDB_CT_source', type: 'INTEGER' },
]

const SESSION_COLUMNS = [
  'username', 'type', 'unread_count', 'unread_first_msg_srv_id', 'unread_first_pat_msg_local_id',
  'unread_first_pat_msg_sort_seq', 'is_hidden', 'summary', 'draft', 'status', 'last_timestamp',
  'sort_timestamp', 'last_clear_unread_timestamp', 'last_msg_locald_id', 'last_msg_type',
  'last_msg_sub_type', 'last_msg_sender', 'last_sender_display_name', 'last_msg_ext_type',
]

function createDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE "${TABLE}" (
      local_id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER, local_type INTEGER, sort_seq INTEGER, real_sender_id INTEGER,
      create_time INTEGER, status INTEGER, upload_status INTEGER, download_status INTEGER,
      server_seq INTEGER, origin_source INTEGER, source TEXT, message_content TEXT,
      compress_content TEXT, packed_info_data BLOB,
      WCDB_CT_message_content INTEGER DEFAULT NULL, WCDB_CT_source INTEGER DEFAULT NULL
    );
    CREATE TABLE Name2Id(user_name TEXT PRIMARY KEY, is_session INTEGER);
    CREATE TABLE SessionTable (
      username TEXT PRIMARY KEY, type INTEGER, unread_count INTEGER,
      unread_first_msg_srv_id INTEGER, unread_first_pat_msg_local_id INTEGER,
      unread_first_pat_msg_sort_seq INTEGER, is_hidden INTEGER, summary TEXT, draft TEXT,
      status INTEGER, last_timestamp INTEGER, sort_timestamp INTEGER,
      last_clear_unread_timestamp INTEGER, last_msg_locald_id INTEGER, last_msg_type INTEGER,
      last_msg_sub_type INTEGER, last_msg_sender TEXT, last_sender_display_name TEXT,
      last_msg_ext_type INTEGER
    );
  `)
  const insertName = db.prepare('INSERT INTO Name2Id(rowid, user_name, is_session) VALUES(?, ?, 1)')
  insertName.run(ME_LOCAL_ID, ME)
  insertName.run(TARGET_LOCAL_ID, TARGET)
  insertName.run(OTHER_LOCAL_ID, OTHER)
  return db
}

function installMessageGuard(db: DatabaseSync, target = TARGET) {
  db.exec(buildVaultStatements(TABLE, MSG_COLUMNS).join('; '))
  db.exec(`DROP TRIGGER IF EXISTS "${softBlockMessageTriggerName(target, TABLE)}"`)
  db.exec(buildMessageTriggerSql({
    targetUsername: target,
    sessionId: target,
    tableName: TABLE,
    columns: MSG_COLUMNS,
    name2IdTable: 'Name2Id',
    name2IdColumn: 'user_name',
  }))
}

function installSessionGuard(db: DatabaseSync, sessionId: string, mode: 'direct' | 'group', target = TARGET) {
  const guard = buildSessionGuardStatements({
    targetUsername: target,
    sessionId,
    mode,
    sessionColumns: SESSION_COLUMNS,
  })
  expect(guard.valid).toBe(true)
  db.exec(guard.insert)
  db.exec(guard.update)
}

let serverId = 1000
function addMessage(
  db: DatabaseSync,
  senderLocalId: number,
  content: string,
  options: { localType?: number; serverId?: number; createTime?: number } = {}
) {
  const id = options.serverId ?? ++serverId
  const time = options.createTime ?? (1_800_000_000 + id)
  db.prepare(
    `INSERT INTO "${TABLE}" (server_id, local_type, sort_seq, real_sender_id, create_time, status, message_content) ` +
    `VALUES (?, ?, ?, ?, ?, 3, ?)`
  ).run(id, options.localType ?? 1, id, senderLocalId, time, content)
  return id
}

function visible(db: DatabaseSync) {
  return db.prepare(`SELECT local_id, server_id, real_sender_id, message_content FROM "${TABLE}" ORDER BY local_id`).all()
    .map((row: any) => ({ ...row }))
}

function vaultRows(db: DatabaseSync) {
  return db.prepare(`SELECT local_id, server_id, real_sender_id, message_content FROM "${softBlockVaultTableName(TABLE)}" ORDER BY _sb_uid`).all()
    .map((row: any) => ({ ...row }))
}

function addSessionRow(db: DatabaseSync, values: Record<string, unknown>) {
  const keys = Object.keys(values)
  db.prepare(
    `INSERT INTO SessionTable (${keys.map((key) => `"${key}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`
  ).run(...keys.map((key) => values[key] as any))
}

function sessionRow(db: DatabaseSync, username: string): Record<string, any> {
  return { ...(db.prepare('SELECT * FROM SessionTable WHERE username = ?').get(username) as any) }
}

function addAntiRevoke(db: DatabaseSync, table = TABLE) {
  db.exec(`
    CREATE TABLE _weflow_anti_revoke_deleted_cache (
      id INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT, local_id INTEGER, server_id INTEGER,
      local_type INTEGER, sort_seq INTEGER, real_sender_id INTEGER, create_time INTEGER,
      message_content TEXT, deleted_at INTEGER
    );
    CREATE TRIGGER "anti_revoke_capture_${table}" AFTER DELETE ON "${table}"
    WHEN OLD.local_type != 10000 AND COALESCE(OLD.real_sender_id, 0) <> ${ME_LOCAL_ID}
    BEGIN
      INSERT INTO _weflow_anti_revoke_deleted_cache
        (tbl, local_id, server_id, local_type, sort_seq, real_sender_id, create_time, message_content, deleted_at)
      VALUES ('${table}', OLD.local_id, OLD.server_id, OLD.local_type, OLD.sort_seq, OLD.real_sender_id,
        OLD.create_time, OLD.message_content, CAST(strftime('%s','now') AS INTEGER));
    END;
    CREATE TRIGGER "anti_revoke_restore_${table}" BEFORE INSERT ON "${table}"
    WHEN NEW.local_type = 10000 AND COALESCE(NEW.message_content, '') <> '对方尝试撤回此消息'
      AND EXISTS (SELECT 1 FROM _weflow_anti_revoke_deleted_cache WHERE tbl = '${table}' AND server_id = NEW.server_id)
    BEGIN
      INSERT INTO "${table}" (server_id, local_type, sort_seq, real_sender_id, create_time, status, message_content)
      SELECT server_id, COALESCE(local_type, 1), COALESCE(sort_seq, NEW.sort_seq), real_sender_id,
             COALESCE(create_time, NEW.create_time), 3, COALESCE(message_content, '')
      FROM _weflow_anti_revoke_deleted_cache
      WHERE tbl = '${table}' AND server_id = NEW.server_id ORDER BY id DESC LIMIT 1;
      DELETE FROM _weflow_anti_revoke_deleted_cache
      WHERE id = (SELECT id FROM _weflow_anti_revoke_deleted_cache
        WHERE tbl = '${table}' AND server_id = NEW.server_id ORDER BY id DESC LIMIT 1);
      INSERT INTO "${table}" (server_id, local_type, sort_seq, real_sender_id, create_time, status, message_content)
      VALUES (COALESCE(NEW.server_id, 0), 10000, COALESCE(NEW.sort_seq, 0) + 1,
        COALESCE(NEW.real_sender_id, 0), COALESCE(NEW.create_time, 0) + 1, 4, '对方尝试撤回此消息');
      SELECT RAISE(IGNORE);
    END;
  `)
}

describe('soft block message trigger', () => {
  it('captures and removes only the blocked sender, including recall markers', () => {
    const db = createDb()
    installMessageGuard(db)

    const helloServerId = ++serverId
    expect(() => addMessage(db, TARGET_LOCAL_ID, 'hello from target', { serverId: helloServerId })).toThrow('weport soft block')
    addMessage(db, ME_LOCAL_ID, 'my own message')
    addMessage(db, OTHER_LOCAL_ID, 'other person')
    expect(() => addMessage(db, TARGET_LOCAL_ID, '对方尝试撤回此消息', { localType: 10000 })).toThrow('weport soft block')

    expect(visible(db).map((row) => row.message_content)).toEqual(['my own message', 'other person'])
    expect(vaultRows(db).map((row) => row.message_content)).toEqual(['hello from target', '对方尝试撤回此消息'])
    expect(vaultRows(db)[0]).toMatchObject({ real_sender_id: TARGET_LOCAL_ID, server_id: helloServerId })
    db.close()
  })

  it('is idempotent when install statements are replayed after captures', () => {
    const db = createDb()
    installMessageGuard(db)
    expect(() => addMessage(db, TARGET_LOCAL_ID, 'first')).toThrow('weport soft block')
    installMessageGuard(db)
    expect(() => addMessage(db, TARGET_LOCAL_ID, 'second')).toThrow('weport soft block')
    expect(visible(db)).toEqual([])
    expect(vaultRows(db).map((row) => row.message_content)).toEqual(['first', 'second'])
    db.close()
  })

  it('keeps blocked messages hidden when anti-recall is also installed', () => {
    const db = createDb()
    addAntiRevoke(db)
    installMessageGuard(db)

    const targetServerId = ++serverId
    expect(() => addMessage(db, TARGET_LOCAL_ID, 'target secret', { serverId: targetServerId })).toThrow('weport soft block')
    expect(visible(db)).toEqual([])
    // WeChat first inserts a raw recall notice, which anti-recall intercepts
    // and replaces with the cached original plus its own system marker. Both
    // nested inserts are still from the blocked sender, so soft block catches them.
    expect(() => addMessage(db, TARGET_LOCAL_ID, '<revokemsg>raw notice</revokemsg>', { localType: 10000, serverId: targetServerId })).toThrow('weport soft block')
    expect(visible(db).filter((row) => row.real_sender_id === TARGET_LOCAL_ID)).toEqual([])
    expect(vaultRows(db).filter((row) => row.message_content === 'target secret')).toHaveLength(1)
    expect(vaultRows(db)).toHaveLength(2)

    const otherServerId = addMessage(db, OTHER_LOCAL_ID, 'other original')
    db.prepare(`DELETE FROM "${TABLE}" WHERE server_id = ?`).run(otherServerId)
    addMessage(db, OTHER_LOCAL_ID, '<revokemsg>raw notice</revokemsg>', { localType: 10000, serverId: otherServerId })
    const visibleOther = visible(db).filter((row) => row.real_sender_id === OTHER_LOCAL_ID)
    expect(visibleOther.map((row) => row.message_content)).toEqual(['other original', '对方尝试撤回此消息'])
    db.close()
  })

  it('does not fire for contacts absent from Name2Id and leaves the table intact', () => {
    const db = createDb()
    installMessageGuard(db, 'wxid_never_in_this_shard')
    addMessage(db, TARGET_LOCAL_ID, 'should stay')
    expect(visible(db).map((row) => row.message_content)).toEqual(['should stay'])
    expect(vaultRows(db)).toEqual([])
    db.close()
  })
})

describe('soft block SessionTable guards', () => {
  it('freezes direct-chat preview and unread increases but still allows read/hide/draft cleanup', () => {
    const db = createDb()
    addSessionRow(db, {
      username: TARGET, type: 0, unread_count: 2, is_hidden: 0, summary: 'old preview', draft: '',
      sort_timestamp: 100, last_timestamp: 100, last_msg_locald_id: 1, last_msg_type: 1,
      last_msg_sender: '', last_sender_display_name: '',
    })
    installSessionGuard(db, TARGET, 'direct')

    db.prepare(
      "UPDATE SessionTable SET summary = 'blocked preview', unread_count = 3, sort_timestamp = 200, last_timestamp = 200, last_msg_locald_id = 9, last_msg_type = 1 WHERE username = ?"
    ).run(TARGET)
    expect(sessionRow(db, TARGET)).toMatchObject({
      summary: 'old preview', unread_count: 2, sort_timestamp: 100, last_timestamp: 100, last_msg_locald_id: 1,
    })

    db.prepare('UPDATE SessionTable SET unread_count = 0 WHERE username = ?').run(TARGET)
    expect(sessionRow(db, TARGET).unread_count).toBe(0)

    db.prepare('UPDATE SessionTable SET unread_count = 1 WHERE username = ?').run(TARGET)
    expect(sessionRow(db, TARGET).unread_count).toBe(0)

    db.prepare("UPDATE SessionTable SET draft = 'later', is_hidden = 1 WHERE username = ?").run(TARGET)
    expect(sessionRow(db, TARGET)).toMatchObject({ draft: 'later', is_hidden: 1 })

    db.prepare("INSERT INTO SessionTable(username, summary, unread_count) VALUES (?, 'new row', 1)").run(TARGET)
    expect((db.prepare('SELECT COUNT(*) AS n FROM SessionTable WHERE username = ?').get(TARGET) as any).n).toBe(1)
    db.close()
  })

  it('blocks only the blocked member from updating a group row and lets others through', () => {
    const db = createDb()
    const group = '12345@chatroom'
    addSessionRow(db, {
      username: group, type: 0, unread_count: 1, is_hidden: 0, summary: 'old group preview', draft: '',
      sort_timestamp: 100, last_timestamp: 100, last_msg_locald_id: 1, last_msg_type: 1,
      last_msg_sender: OTHER, last_sender_display_name: 'Other',
    })
    installSessionGuard(db, group, 'group')

    const blockedGesture = db.prepare(
      `UPDATE SessionTable SET summary = ?, unread_count = ?, sort_timestamp = ?, last_timestamp = ?,
        last_msg_locald_id = ?, last_msg_type = 1, last_msg_sender = ?, last_sender_display_name = ? WHERE username = ?`
    )
    blockedGesture.run('target preview', 2, 200, 200, 9, TARGET, 'Target', group)
    expect(sessionRow(db, group)).toMatchObject({ summary: 'old group preview', unread_count: 1, last_msg_sender: OTHER })

    db.prepare('UPDATE SessionTable SET unread_count = 0 WHERE username = ?').run(group)
    expect(sessionRow(db, group).unread_count).toBe(0)

    blockedGesture.run('target ping', 1, 300, 300, 10, TARGET, 'Target', group)
    expect(sessionRow(db, group)).toMatchObject({ summary: 'old group preview', unread_count: 0, last_msg_sender: OTHER })

    blockedGesture.run('other reply', 1, 400, 400, 11, OTHER, 'Other', group)
    expect(sessionRow(db, group)).toMatchObject({ summary: 'other reply', unread_count: 1, last_msg_sender: OTHER })

    db.prepare(
      "INSERT INTO SessionTable(username, summary, unread_count, last_msg_sender) VALUES (?, 'target row', 1, ?)"
    ).run(group, TARGET)
    expect((db.prepare('SELECT COUNT(*) AS n FROM SessionTable WHERE username = ?').get(group) as any).n).toBe(1)
    db.close()
  })

  it('refuses to build a guard for an unrecognised SessionTable layout', () => {
    const guard = buildSessionGuardStatements({
      targetUsername: TARGET,
      sessionId: TARGET,
      mode: 'direct',
      sessionColumns: ['username', 'something_else'],
    })
    expect(guard.valid).toBe(false)
    const names = softBlockSessionTriggerNames(TARGET, TARGET)
    expect(names.insert).toContain('_weport_soft_block_session_ins_')
    expect(names.update).toContain('_weport_soft_block_session_upd_')
  })
})

describe('soft block restore', () => {
  it('restores captured messages in order, includes system messages and leaves other rows untouched', () => {
    const db = createDb()
    installMessageGuard(db)
    expect(() => addMessage(db, TARGET_LOCAL_ID, 'one', { serverId: 11, createTime: 10 })).toThrow('weport soft block')
    addMessage(db, OTHER_LOCAL_ID, 'other', { serverId: 12, createTime: 11 })
    expect(() => addMessage(db, TARGET_LOCAL_ID, 'two', { serverId: 13, createTime: 12 })).toThrow('weport soft block')
    expect(() => addMessage(db, TARGET_LOCAL_ID, '对方尝试撤回此消息', { localType: 10000, serverId: 14, createTime: 13 })).toThrow('weport soft block')

    const trigger = softBlockMessageTriggerName(TARGET, TABLE)
    db.exec(`DROP TRIGGER "${trigger}"`)
    const restore = buildRestoreStatements(TABLE, MSG_COLUMNS, TARGET)!
    db.exec(restore.insert)
    expect((db.prepare(restore.missing).get() as any).n).toBe(0)
    db.exec(restore.purge)
    expect(vaultRows(db)).toEqual([])
    db.exec(`DROP TABLE "${softBlockVaultTableName(TABLE)}"`)

    expect(visible(db).map((row) => row.message_content).sort()).toEqual(['one', 'other', 'two', '对方尝试撤回此消息'])
    db.exec(`DROP TRIGGER IF EXISTS "${trigger}"`)
    db.close()
  })
})

describe('soft block persistence helpers', () => {
  it('normalizes corrupt entries and keeps accounts independent', () => {
    const raw = {
      acc_a: {
        wxid_target: { displayName: ' Target ', blockedAt: 123 },
        wxid_bad: null,
        '': { blockedAt: 5 },
      },
      acc_b: { wxid_other: { blockedAt: 456 } },
      broken: 'nope',
    }
    const store = normalizeSoftBlockStore(raw)
    expect(softBlockTargetsForAccount(store, 'acc_a')).toEqual([
      { targetUsername: 'wxid_target', displayName: 'Target', blockedAt: 123 },
    ])
    expect(softBlockTargetsForAccount(store, 'acc_b')).toEqual([
      { targetUsername: 'wxid_other', displayName: undefined, blockedAt: 456 },
    ])
    expect(softBlockTargetsForAccount(store, 'missing')).toEqual([])
  })

  it('adds and removes a rule without touching another account', () => {
    let store: unknown = { acc_a: { wxid_one: { blockedAt: 1 } }, acc_b: { wxid_two: { blockedAt: 2 } } }
    store = withSoftBlockRule(store, 'acc_a', 'wxid_three', { displayName: 'Three', blockedAt: 3 })
    expect(softBlockTargetsForAccount(store, 'acc_a').map((row) => row.targetUsername)).toEqual(['wxid_three', 'wxid_one'])
    expect(softBlockTargetsForAccount(store, 'acc_b').map((row) => row.targetUsername)).toEqual(['wxid_two'])
    store = withoutSoftBlockRule(store, 'acc_a', 'wxid_three')
    expect(softBlockTargetsForAccount(store, 'acc_a').map((row) => row.targetUsername)).toEqual(['wxid_one'])
    store = withoutSoftBlockRule(store, 'acc_a', 'wxid_one')
    expect(softBlockTargetsForAccount(store, 'acc_a')).toEqual([])
    expect(softBlockTargetsForAccount(store, 'acc_b').map((row) => row.targetUsername)).toEqual(['wxid_two'])
  })
})

function install(db: DatabaseSync, options: { blockedAtSec?: number } = {}) {
  db.exec(buildVaultStatements(TABLE, MSG_COLUMNS).join('; '))
  const sql = buildMessageTriggerSql({
    targetUsername: TARGET, sessionId: TARGET, tableName: TABLE, columns: MSG_COLUMNS,
    name2IdTable: 'Name2Id', name2IdColumn: 'user_name', ...options,
  })
  db.exec(sql)
  return sql
}

describe('soft block strict mode', () => {
  it('fails the insert, keeps the vault copy without the placeholder id, and restores it', () => {
    const db = createDb()
    install(db, { blockedAtSec: 100 })
    expect(() => addMessage(db, TARGET_LOCAL_ID, 'new', { serverId: 1, createTime: 200 })).toThrow('weport soft block')
    expect(() => addMessage(db, TARGET_LOCAL_ID, 'new', { serverId: 1, createTime: 200 })).toThrow()
    addMessage(db, TARGET_LOCAL_ID, 'replayed history', { serverId: 2, createTime: 50 })
    addMessage(db, ME_LOCAL_ID, 'mine', { serverId: 3, createTime: 201 })
    expect(visible(db).map((row) => row.message_content)).toEqual(['replayed history', 'mine'])
    expect(vaultRows(db)).toEqual([{ local_id: null, server_id: 1, real_sender_id: TARGET_LOCAL_ID, message_content: 'new' }])

    db.exec(`DROP TRIGGER "${softBlockMessageTriggerName(TARGET, TABLE)}"`)
    const restore = buildRestoreStatements(TABLE, MSG_COLUMNS, TARGET)!
    db.exec(restore.insert)
    db.exec(restore.purge)
    expect(visible(db).map((row) => row.message_content)).toContain('new')
    expect(vaultRows(db)).toEqual([])
    db.close()
  })
})

describe('soft block install safety', () => {
  it('stores the trigger text verbatim, so an unchanged rule is not reinstalled', () => {
    const db = createDb()
    const sql = install(db)
    const row = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?')
      .get(softBlockMessageTriggerName(TARGET, TABLE)) as any
    expect(row.sql).toBe(sql)
    db.close()
  })

  it('preserves both rejected writes when a local_id is reused', () => {
    const db = createDb()
    install(db)
    const insert = db.prepare(
      `INSERT INTO "${TABLE}" (local_id, server_id, local_type, real_sender_id, create_time, message_content) VALUES (7, ?, 1, ${TARGET_LOCAL_ID}, ?, ?)`
    )
    expect(() => insert.run(1, 10, 'first')).toThrow('weport soft block')
    expect(() => insert.run(2, 11, 'second')).toThrow('weport soft block')
    expect(vaultRows(db).map((row) => row.message_content)).toEqual(['first', 'second'])
    db.exec(`DROP TRIGGER "${softBlockMessageTriggerName(TARGET, TABLE)}"`)
    const restore = buildRestoreStatements(TABLE, MSG_COLUMNS, TARGET)!
    db.exec(restore.insert)
    db.exec(restore.purge)
    expect(visible(db).map((row) => row.message_content)).toEqual(['first', 'second'])
    expect(vaultRows(db)).toEqual([])
    db.close()
  })

  it('keeps both messages when the original local_id is taken at restore time', () => {
    const db = createDb()
    install(db)
    expect(() => db.exec(`INSERT INTO "${TABLE}" (local_id, server_id, local_type, real_sender_id, create_time, message_content) VALUES (7, 1, 1, ${TARGET_LOCAL_ID}, 10, 'vaulted')`)).toThrow('weport soft block')
    db.exec(`DROP TRIGGER "${softBlockMessageTriggerName(TARGET, TABLE)}"`)
    db.exec(`INSERT INTO "${TABLE}" (local_id, server_id, local_type, real_sender_id, create_time, message_content) VALUES (7, 2, 1, ${ME_LOCAL_ID}, 11, 'mine')`)
    const restore = buildRestoreStatements(TABLE, MSG_COLUMNS, TARGET)!
    db.exec(restore.insert)
    db.exec(restore.purge)
    expect(visible(db).map((row) => row.message_content).sort()).toEqual(['mine', 'vaulted'])
    db.close()
  })

  it('sweeps messages that arrived without a trigger, only since the rule was created', () => {
    const db = createDb()
    addMessage(db, TARGET_LOCAL_ID, 'before rule', { serverId: 1, createTime: 50 })
    addMessage(db, TARGET_LOCAL_ID, 'slipped through', { serverId: 2, createTime: 150 })
    addMessage(db, ME_LOCAL_ID, 'mine', { serverId: 3, createTime: 160 })
    db.exec(buildVaultStatements(TABLE, MSG_COLUMNS).join('; '))
    const sweep = buildSweepStatements({
      targetUsername: TARGET, sessionId: TARGET, tableName: TABLE, columns: MSG_COLUMNS,
      senderRowId: TARGET_LOCAL_ID, blockedAtSec: 100,
    })!
    expect((db.prepare(sweep.count).get() as any).n).toBe(1)
    for (const sql of sweep.statements) db.exec(sql)
    expect(visible(db).map((row) => row.message_content)).toEqual(['before rule', 'mine'])
    expect(vaultRows(db).map((row) => row.message_content)).toEqual(['slipped through'])
    expect((db.prepare(sweep.count).get() as any).n).toBe(0)
    db.close()
  })

  it('lets the account owner create the direct session row again', () => {
    const db = createDb()
    installSessionGuard(db, TARGET, 'direct')
    addSessionRow(db, { username: TARGET, unread_count: 0, summary: 'my first message' })
    expect(sessionRow(db, TARGET).summary).toBe('my first message')
    db.close()
  })
})
