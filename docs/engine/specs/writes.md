# Write Operations

The v2 engine writes to the user's WeChat databases for six features: anti-recall protection, Moments delete protection, Moments post deletion, message editing, message deletion and marking sessions read. Implementation: `electron/engine/domains/writes.ts` and `electron/engine/write/antiRecall.ts`. Tests: `electron/engine/domains/writes.test.ts`. Cross-engine evidence: `npm run engine:write-compat`.

## Common Rules

- Every write runs inside `wcdbReadOnlyGuard.runWrite`, so the read-only guard's audit trail records it. Callers in the main process take a snapshot first (`withWriteSnapshot`).
- Each database is changed in one `BEGIN IMMEDIATE` transaction on a writer connection. The connection is closed afterwards, so no write handle stays open next to WeChat. The busy timeout is 5 s.
- Without an open account every operation returns `{ success: false, error: '数据库未连接' }`.
- Unlike the legacy engine, scan-mode accounts (per-database keys) also accept writes, because no mirror copy exists any more.

## Anti-Recall Protection

WeChat processes a recall in two steps. It deletes the original row from `Msg_<md5>` and inserts a system notice (`local_type = 10000`) with the same `server_id`. Two triggers per chat table preserve the message.

- **Capture trigger** `anti_revoke_capture_delete_<table>` (`AFTER DELETE`): copies a deleted row into `_weflow_anti_revoke_deleted_cache` together with the table name and the deletion time. Two kinds of row are not captured:
  - system notices;
  - rows whose `create_time` is more than 3 days old, since such messages can no longer be recalled.

  Each capture first removes that table's cache rows that were deleted more than 1 day ago. The deletion uses the index `weport_anti_recall_cache_age (tbl, deleted_at)`.
- **Restore trigger** `anti_revoke_block_insert_<table>` (`BEFORE INSERT`) fires on a system notice whose text is not the marker and which has a cached original. The match is on `server_id` when it is non-zero, otherwise on `local_id`. The trigger runs these steps:
  1. Re-inserts every matching cached row, in capture order, with a new `local_id`.
  2. Deletes those rows from the cache.
  3. Inserts the marker notice `对方尝试撤回此消息`:
     - `local_type` 10000, `status` 4;
     - `sort_seq` and `create_time` are those of the incoming notice plus 1;
     - `server_id`, `real_sender_id` and `server_seq` are taken from the incoming notice.
  4. Drops the incoming notice (`RAISE(IGNORE)`).
- **Columns.** The cached and restored columns are the WeChat 4.x message columns that exist in both the chat table and the cache table, so a table without a column is still protected.
- **Names.** Object names are those of Weport 1.x, so existing installations are recognised:
  - `install` replaces any trigger whose definition differs from the current one (for example a 1.x trigger);
  - `check` reports `installed` only when both triggers exist on every table of the chat;
  - `uninstall` drops both triggers and keeps the cache table, which may still hold captured rows.

### Requests

| Request | Result |
|---|---|
| `checkMessageAntiRevokeTriggers(sessionIds)` | `{ success, rows: [{ sessionId, success, installed }] }`. A chat without tables reports `installed: false`. |
| `installMessageAntiRevokeTriggers(sessionIds)` | `{ success, rows: [{ sessionId, success, alreadyInstalled }] }`. A chat without tables fails with `无法确认防撤回消息表`. |
| `uninstallMessageAntiRevokeTriggers(sessionIds)` | `{ success, rows: [{ sessionId, success }] }`. A chat without tables succeeds. |

- Session ids are trimmed, de-duplicated and stripped of empty values. An empty list returns `{ success: true, rows: [] }`.
- A batch fails when any row fails. Its `error` is the first row error.

## Moments Delete Protection and Post Deletion

- `installSnsBlockDeleteTrigger()` creates `block_delete_SnsTimeLine`, a `BEFORE DELETE` trigger on `SnsTimeLine` that ignores every delete. It returns `{ success, alreadyInstalled }`.
- `uninstallSnsBlockDeleteTrigger()` drops the trigger. It succeeds even when the trigger is absent.
- `checkSnsBlockDeleteTrigger()` returns `{ success, installed }`.
- `deleteSnsPost(postId)`:
  - removes the post whose `tid` equals the decimal id, read as a signed 64-bit value;
  - lifts the protection for this one statement and restores it in the same transaction, because the protection is aimed at WeChat's deletions and not at the user's own;
  - returns `记录不存在` for a non-numeric id or a missing post. The legacy engine behaves the same.

## Message Editing and Deletion

- `updateMessage(sessionId, localId, createTime, newContent)` sets `message_content` to the new text. It sets `compress_content` to NULL and changes `WCDB_CT_message_content` from 4 (zstd) to 0.
  - The legacy engine left the zstd flag set on a plain-text value.
  - The match is on `local_id` and, when `createTime` is non-zero, also on `create_time`. The chat's shards are searched in order.
- `deleteMessage(sessionId, localId, createTime, dbPathHint?)` deletes the row matched the same way. A `dbPathHint` naming one of the chat's shards limits the search to that shard.
- Both return `未找到消息` when no row matched. The legacy engine reported success for an edit that matched nothing.

## Sessions

- `markAllSessionsRead()` sets `SessionTable.unread_count` to 0 on every row where it is non-zero. No other column changes, as in the legacy engine.

## Differences from the Legacy Engine

- The v2 engine no longer creates the unused `_weflow_anti_revoke_pending` table (`docs/engine/differences.json`).
- The capture trigger limits what the cache holds: only recent messages are captured, and expired rows are purged on each capture. The legacy cache grew with every deletion until the next recall.
- Edits store plain text with a matching compression flag and report a miss instead of a silent success.
- Scan-mode accounts accept writes.
- Weport 1.x cannot re-install over v2 triggers, because its upgrade step expects its own SQL. It still detects and removes them.
