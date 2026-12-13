// Schema census: records the table, index and trigger schema of every database
// in the user's WeChat account (read-only, live files), with per-chat table
// names collapsed to a placeholder so no contact hash is recorded. No row data
// is read. Output: docs/engine/wechat-schema.json (sanitised, committable).
//
// Run: electron scripts/engine/real-profile-bridge.cjs scripts/engine/schema-census.mjs [wechatVersion]
import Database from 'better-sqlite3-multiple-ciphers'
import fs from 'node:fs'
import path from 'node:path'
import { findAccountDir, listDatabases, readBridgeInput } from './real-profile.mjs'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const input = readBridgeInput()
const storage = path.join(findAccountDir(input.dbPath, input.wxid), 'db_storage')

const HASHED_TABLE = /([A-Za-z]+_)[0-9a-f]{32}(?![0-9a-f])/g
const sanitise = (text) => String(text || '').replace(HASHED_TABLE, '$1{md5}')

const databases = {}
for (const file of listDatabases(storage)) {
  const rel = path.relative(storage, file).replace(/\\/g, '/')
  // Message and media shards share one schema; record them under a pattern.
  const key = rel.replace(/_(\d+)\.db$/, '_{n}.db')
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    db.pragma(`cipher='sqlcipher'`)
    db.pragma('legacy=4')
    db.pragma(`hexkey='${input.key}'`)
    db.pragma('query_only=1')
    const rows = db.prepare(`select type, name, tbl_name, sql from sqlite_master where name not like 'sqlite_%' order by type, name`).all()
    const objects = new Map()
    for (const row of rows) {
      const name = sanitise(row.name)
      const id = `${row.type}:${name}`
      if (!objects.has(id)) {
        // Trigger bodies installed by the legacy engine are WeFlow-authored SQL;
        // only their names and target tables are recorded.
        const sql = row.type === 'trigger' ? null : sanitise(row.sql)
        const entry = { type: row.type, name, table: sanitise(row.tbl_name), sql, instances: 0 }
        if (row.type === 'table') {
          entry.columns = db.prepare(`select name, type, "notnull", pk, dflt_value from pragma_table_info(?)`).all(row.name)
            .map((c) => ({ name: c.name, type: c.type, notNull: !!c.notnull, pk: c.pk, default: c.dflt_value }))
        }
        objects.set(id, entry)
      }
      objects.get(id).instances++
    }
    const record = databases[key] || { files: 0, journalMode: db.pragma('journal_mode', { simple: true }), pageSize: db.pragma('page_size', { simple: true }), objects: {} }
    record.files++
    for (const [id, entry] of objects) {
      const existing = record.objects[id]
      if (!existing) record.objects[id] = entry
      else existing.instances = Math.max(existing.instances, entry.instances)
    }
    databases[key] = record
  } finally {
    db.close()
  }
}

const out = {
  description: 'WeChat 4.x database schema observed on one Windows account. Per-chat hashed table names are collapsed to {md5}; instances is the largest per-file count. No row data was read.',
  recordedAt: new Date().toISOString().slice(0, 10),
  wechatVersion: process.argv[2] || 'unknown',
  platform: `${process.platform}-${process.arch}`,
  databases: Object.fromEntries(Object.entries(databases).sort(([a], [b]) => a.localeCompare(b)).map(([name, record]) => [name, {
    ...record,
    objects: Object.values(record.objects),
  }])),
}
const target = path.join(ROOT, 'docs', 'engine', 'wechat-schema.json')
fs.writeFileSync(target, `${JSON.stringify(out, null, 2)}\n`)
const tableCount = Object.values(out.databases).reduce((sum, d) => sum + d.objects.filter((o) => o.type === 'table').length, 0)
console.log(`schema census: ${Object.keys(out.databases).length} database kinds, ${tableCount} distinct tables -> docs/engine/wechat-schema.json`)
