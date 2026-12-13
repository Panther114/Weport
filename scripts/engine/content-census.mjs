// Content census: aggregate statistics about how WeChat stores message rows
// (types, compression flags, storage classes, sizes). Counts only; no
// message content, identifiers or names are printed. Read-only on live files.
//
// Run: electron scripts/engine/real-profile-bridge.cjs scripts/engine/content-census.mjs
import Database from 'better-sqlite3-multiple-ciphers'
import path from 'node:path'
import { findAccountDir, listDatabases, readBridgeInput } from './real-profile.mjs'

const input = readBridgeInput()
const storage = path.join(findAccountDir(input.dbPath, input.wxid), 'db_storage')
const open = (file) => {
  const db = new Database(file, { readonly: true, fileMustExist: true })
  db.pragma(`cipher='sqlcipher'`); db.pragma('legacy=4'); db.pragma(`hexkey='${input.key}'`); db.pragma('query_only=1')
  return db
}
const stats = new Map()
let zstdMagic = 0, zstdChecked = 0
for (const file of listDatabases(storage).filter((f) => /message[\\/](biz_)?message_\d+\.db$/.test(f))) {
  const db = open(file)
  const tables = db.prepare(`select name from sqlite_master where type='table' and name like 'Msg\\_%' escape '\\'`).all().map((r) => r.name)
  for (const t of tables) {
    const rows = db.prepare(`select local_type t, WCDB_CT_message_content ct, typeof(message_content) mc, typeof(compress_content) cc,
      typeof(packed_info_data) pk, count(*) n, avg(length(message_content)) len,
      sum(case when real_sender_id = 0 then 1 else 0 end) s0, sum(case when source is not null and source <> '' then 1 else 0 end) src
      from "${t}" group by 1,2,3,4,5`).all()
    for (const r of rows) {
      const key = `${r.t}|ct=${r.ct}|mc=${r.mc}|cc=${r.cc}|pk=${r.pk}`
      const s = stats.get(key) || { n: 0, len: 0, s0: 0, src: 0 }
      s.len = (s.len * s.n + (r.len || 0) * r.n) / (s.n + r.n); s.n += r.n; s.s0 += r.s0; s.src += r.src
      stats.set(key, s)
    }
    for (const r of db.prepare(`select message_content m from "${t}" where WCDB_CT_message_content = 4 limit 3`).all()) {
      zstdChecked++
      const b = Buffer.isBuffer(r.m) ? r.m : Buffer.from(String(r.m), 'latin1')
      if (b.subarray(0, 4).equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))) zstdMagic++
    }
  }
  db.close()
}
const typeHigh = (t) => `${t & 0xffffffff}${t > 0xffffffff ? ` (sub ${Math.floor(t / 2 ** 32)})` : ''}`
console.log('local_type | ct | message_content | compress_content | packed_info | rows | avg len | sender0 | source')
for (const [key, s] of [...stats].sort((a, b) => b[1].n - a[1].n)) {
  const [t, ...rest] = key.split('|')
  console.log(`${typeHigh(Number(t)).padEnd(14)} ${rest.join(' ').padEnd(48)} ${String(s.n).padStart(7)} ${String(Math.round(s.len)).padStart(6)} ${String(s.s0).padStart(6)} ${String(s.src).padStart(6)}`)
}
console.log(`zstd magic in ct=4 samples: ${zstdMagic}/${zstdChecked}`)
