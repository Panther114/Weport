# Engine Host Protocol

## Scope

This specification describes the request/response protocol between `wcdbService` (main process) and the engine host, as observed from the `pre-mit-baseline` build. The v2 engine (`electron/engine/`) implements the same protocol so that callers do not change. Facts below were measured with `scripts/engine/legacy-oracle.mjs` on the synthetic account; the authoritative per-request record is `electron/engine/testing/golden/host-trace.json`.

## Transport

- Request: `{ id, type, payload }`. Response: `{ id, result }` or `{ id, error }`.
- Payload field names per type are listed in `electron/engine/host/dispatch.ts`.
- Most results are envelopes `{ success: true, ... }` or `{ success: false, error }`. Exceptions: `open` and `isConnected` return a boolean; `getLastInitError` returns a string or `null`.
- Unsolicited events are `{ id: -1, type, payload }`; the only event type is `monitor` (see `monitor.md`). `{ id: -2, type: 'shutdown' }` closes the account and ends the process.

## Engine Process and Selection

`WEPORT_ENGINE` selects the host that `wcdbService` talks to (`electron/services/engineHostClient.ts`):

| Value | Host |
|---|---|
| `legacy` (default, also any other value) | The legacy WCDB host (`WeFlow` executable, Node IPC with JSON). |
| `v2` | `dist-electron/engineHost.js` in an Electron `utilityProcess`. From a worker thread, where `utilityProcess` is unavailable (report workers), the same script runs as a Node-mode child of the app executable over the Node IPC channel. |
| `shadow` | Legacy answers every request. Read requests are also sent to v2, and the results are compared with object keys sorted. Writes, cursors, `execQuery`, table snapshots, `setMonitor` and `verifyUser` are never mirrored. The log carries request types, counts and timings only (`[engine-shadow]` lines). |

The v2 process transport is structured clone. All results are plain JSON values, which `scripts/engine/host-replay.mjs` checks for every recorded request; with `--process` it replays through the built engine script as a separate process.

## Value Encoding

Row-returning requests (`execQuery`, `getSessions`, message batches, `getNewMessages`, `getMessages`) return each row as an object whose values are strings:

| SQLite storage class | Encoding | Example |
|---|---|---|
| NULL | empty string | `""` |
| INTEGER | decimal, 64-bit exact | `"25769803825"`, `"9223372036854775807"` |
| REAL | `printf("%f")`: fixed point, six decimals | `"1.500000"`, `"-0.000000"`, `"100000000000000000000.000000"` |
| TEXT | unchanged | `"tëxt"` |
| BLOB | lowercase hexadecimal, even when the bytes are valid UTF-8 | `"48656c6c6f"`; empty BLOB → `""` |

- Object keys are sorted. With duplicate column names the last value wins.
- Compressed columns are not decompressed: `message_content` with `WCDB_CT_message_content = "4"` is returned as hex of a zstd frame. Services decode it.
- Implementation: `electron/engine/core/legacyValues.ts`.

## execQuery

- `kind` selects the default database when `path` is empty: `contact` → `contact/contact.db`, `session` → `session/session.db`, `emoticon` → `emoticon/emoticon.db`. Any other kind with an empty path returns `{ success: true, rows: [] }`.
- With a path, the query runs on that database. The v2 engine refuses paths outside the open account's `db_storage`.
- Write statements are refused by `wcdbReadOnlyGuard` with `只读上下文拒绝写语句：<reason>`.
- SQL errors return `{ success: false, error }`. The legacy text is `执行查询失败: -3`; v2 returns `执行查询失败：<SQLite message>` (recorded difference: error text only).
- The legacy host ignored bound parameters (each `?` read as NULL). The v2 engine binds them. No caller passes parameters today.

## Connection State

- `open(accountDir, hexKey)`: `true` when `db_storage/session/session.db` decrypts with the key. Re-opening with the same arguments is a no-op; different arguments close the previous account first.
- `close` and `shutdown` return `{ success: true }` and release every connection.
- Requests that need an open account return `{ success: false, error: '数据库未连接' }` when none is open (legacy text: `WCDB 未连接`; no caller compares the text).

## Catalogue

- `listMessageDbs`: `db_storage/message/(biz_)?message_<n>.db`, sorted by file name, as absolute paths.
- `listMediaDbs`: `db_storage/message/media_<n>.db`, sorted by file name.
- `listTables(kind, dbPath)`: table names of the database in name order, without SQLite internal tables (`sqlite_*`).
- `getMessageTableColumns(dbPath, tableName)`: column names in declaration order.
