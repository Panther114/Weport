# Message Lookups

## Scope

This specification defines the message lookup requests served by
`electron/engine/domains/lookups.ts`: single-message reads, paged message
lists, type-filtered lists, table metadata, schema and time ranges, the media
stream, and per-session type and date statistics. Each request keeps the
request and response shape of the legacy host protocol
(`docs/engine/specs/host-protocol.md`), so the values below are the ones the
services already consume.

Every method returns an envelope with `success: true` and its payload, or
`success: false` and an `error` string. Requests that need an open account
return `数据库未连接` when none is open.

## Shared Conventions

- **Message tables.** A session's message tables are the `Msg_<md5(username)>`
  tables of the account's message shards, in shard file-name order, as returned
  by `MessageTables.tablesFor`. A session without such a table is an unknown
  session: list requests return an empty collection, statistics return zero
  values, and `getMessageById` returns its not-found error.
- **Row encoding.** Rows are returned in the legacy string encoding
  (`encodeLegacyRow`): integers in decimal, BLOBs as lowercase hexadecimal,
  NULL as the empty string, keys sorted. Compressed `message_content` is not
  decompressed, except in `getMediaStream`, which needs the XML text.
- **Ordering key.** Rows are ordered by `(create_time, sort_seq, local_id)`.
  "Descending" means newest first, "ascending" oldest first.
- **Derived fields.** Full message rows carry `_db_path` (absolute shard path)
  and `table_name` next to the columns, and `sender_username` (the `Name2Id`
  user name for `real_sender_id`, empty when unresolved).
- **Timestamp normalisation.** Statistics accept begin and end timestamps in
  seconds. A value that is absent, zero or negative means "unbounded". Values
  above `1e12` are treated as milliseconds and divided by 1000. Both bounds are
  inclusive.
- **Batch inputs.** Batch methods trim each session id, drop empty ids and
  duplicates, and preserve the remaining order. An empty list yields an empty
  result object.
- **Parameter binding.** Every value placed in SQL is a bound parameter; table
  names come from `MessageTables` or are validated against `sqlite_master`
  before use. Identifier lists passed to `IN (...)` are chunked to at most 500
  entries.
- **Day grouping.** Calendar dates are the local date of `create_time` in the
  time zone of the host (`Asia/Shanghai` for the recorded account), formatted
  `YYYY-MM-DD`.

## getMessages

Input: `sessionId`, `limit`, `offset`.

Output: `messages`, the full message rows of the session, newest first, merged
across all shards and paged. A positive `limit` with `offset` selects the
window `[offset, offset + limit)` of the merged order. `limit` of zero or less
means no limit; `offset` defaults to zero and negative values are treated as
zero.

Edge cases: an unknown session yields `messages: []`. The result never
truncates a page when the requested window is shorter than the remaining rows.

## getMessageById

Input: `sessionId`, `localId`.

Output: `message`, the full message row with that `local_id`, together with the
derived fields. The first matching row in shard order is returned.

Edge cases: when no table contains the id, the result is
`{ success: false, error: '未找到消息' }`; an unknown session is reported the
same way. A non-numeric id never matches.

## getMessageByServerId

Input: `sessionId`, `svrid`.

Output: `row`, an object with exactly the columns `compress_content`,
`local_type` and `message_content` of the message whose `server_id` equals
`svrid`, in the legacy encoding.

Edge cases: a missing message, a non-numeric `svrid`, or an unknown session
yields `row: null` with `success: true`.

## getMessagesByType

Input: `sessionId`, `localType`, `ascending`, `limit`, `offset`.

Output: `rows`, the message rows whose `local_type` equals the full 64-bit
value of `localType`, merged across shards. Each row carries the columns, plus
`db_path` and `table_name`; it does not carry `_db_path` or `sender_username`.
`ascending` selects the ordering direction. `limit` of zero or less means no
limit.

Edge cases: `local_type` stores an app-message subtype in the high 32 bits, so
a request for `49` matches only app messages without a subtype, not subtype
carrying messages. An unknown session yields `rows: []`.

## getMessageMeta

Input: `dbPath`, `tableName`, `limit`, `offset`.

Output: `rows`, projections of `create_time`, `local_type` and
`real_sender_id`, oldest first by `(create_time, local_id)` and paged by
`limit`/`offset`.

Edge cases: a table that is unknown to the database's `sqlite_master` yields
`rows: []`. A `limit` of zero or less means no limit.

## getMessageTableTimeRange

Input: `dbPath`, `tableName`.

Output: `data` with `column: 'create_time'`, `first_ts` (minimum
`create_time`) and `last_ts` (maximum `create_time`). An empty table yields
zero for both bounds. An unknown table, or a database file that does not exist,
yields `column: ''` with zero bounds, as in the legacy engine.

`getMessageMeta` and `getMessageTableColumns` return empty lists for an unknown
table or a missing database file, and `execQuery` reports a missing database
file as an error instead of an empty result.

## getTableSchema

Input: `kind`, `dbPath`, `tableName`.

Output: `schema`, the `CREATE` statement stored in `sqlite_master` for the
table. When `dbPath` is empty the database is selected by kind (`contact`,
`session`, `emoticon`); other kinds without a path resolve to no database.
An unknown table, or a database file that does not exist, yields `{ success: false, error: 'table_not_found' }`, as in the legacy engine (measured on a real profile).

## getMediaStream

Input: `options` with `sessionId`, `mediaType` (`image`, `video` or `all`),
`beginTimestamp`, `endTimestamp`, `limit`, `offset`.

Output: `items`, `hasMore`, `nextOffset`, `streamSource: 'native'`,
`pageCacheHit: false`, `nativeLimit`, `nativeRows` and `elapsedMs`.

- The scan covers the requested session, or every session of `SessionTable`
  ordered by `sort_timestamp` when no session is given.
- Candidate rows are messages whose low 32 bits of `local_type` are `3`
  (image) or `43` (video); `mediaType` narrows the set. They are ordered newest
  first by the ordering key and filtered by the inclusive timestamp bounds.
- Each item carries `sessionId`, `sessionDisplayName`, `mediaType`, `localId`,
  `serverId`, `createTime`, `localType`, `senderUsername` (the decimal
  `real_sender_id`), `isSend: null`, and the derived media fields. Image items
  add `imageMd5` when the XML names one. Video items add `videoMd5` and
  `content`, the decompressed or decoded `message_content` XML.
- `sessionDisplayName` is the contact remark, else the contact nick name, else
  the username.
- `limit` defaults to 240 and is clamped to `[40, 1200]`. `nativeLimit` is the
  larger of `limit` and 320, capped at 720 and at 1200. `nativeRows` is the
  number of rows read at `offset` before the page is cut to `limit`.
  `nextOffset` advances by the returned item count. `hasMore` is true when the
  scan or the page window has more rows.

Edge cases: no matching rows yield `items: []`, `hasMore: false` and
`nextOffset` equal to `offset`. Unknown sessions are treated as empty scans.

## getSessionMessageTypeStats

Input: `sessionId`, `beginTimestamp`, `endTimestamp`.

Output: `data` with the keys `total_messages`, `first_timestamp`,
`last_timestamp`, `image_messages`, `voice_messages`, `video_messages`,
`emoji_messages`, `file_messages`, `transfer_messages`,
`red_packet_messages`, `call_messages`, `group_my_messages` and
`group_sender_count`.

The counters are computed by SQL aggregation over the session's tables within
the inclusive timestamp bounds:

| Counter | `local_type` (full 64-bit value) |
|---|---|
| `image_messages` | `3` |
| `voice_messages` | `34` |
| `video_messages` | `43` |
| `emoji_messages` | `47` |
| `call_messages` | `50` |
| `file_messages` | `25769803825`, `34359738417`, `103079215153` |
| `transfer_messages` | `8589934592049` |
| `red_packet_messages` | `8594229559345` |

`first_timestamp` and `last_timestamp` are the minimum and maximum
`create_time` in range.

Group sessions (ids ending in `@chatroom`) additionally count
`group_sender_count`, the number of distinct resolved senders
(`real_sender_id` mapped through each shard's `Name2Id`, then deduplicated by
username across shards), and `group_my_messages`, the number of group rows sent
by the account owner (`real_sender_id` equal to the owner's `Name2Id` row). For
other sessions both are zero.

Difference from the legacy engine: it summed distinct `real_sender_id` values
per shard. Sender ids are local to a shard, so a member who appears in several
shards was counted once per shard. On the ten busiest groups of a real profile
the legacy value exceeded the true number of speakers in eight cases (for
example 23 against 13).

Edge cases: an unknown session, an empty range, or an empty table yields all
counters zero, `first_timestamp: 0` and `last_timestamp: 0`. A begin after the
end yields the same zero result because the bounds are applied as given.

## getSessionMessageTypeStatsBatch

Input: `sessionIds`, `options` with `beginTimestamp`, `endTimestamp`,
`quickMode`, `includeGroupSenderCount`.

Output: `data`, an object keyed by session id whose value has the same shape as
`getSessionMessageTypeStats`. `quickMode` does not change the counters.
`includeGroupSenderCount: false` sets `group_sender_count` to zero for group
sessions; it defaults to true.

Edge cases: `sessionIds` is normalised as described in Shared Conventions; an
unknown session maps to the all-zero object; an empty list yields `data: {}`.

## getSessionMessageDateCounts

Input: `sessionId`.

Output: `counts`, an object mapping each local calendar date to the number of
messages of that date, aggregated across shards. Counts are positive integers;
dates sort in ascending order.

Edge cases: an unknown or empty session yields `counts: {}`.

## getSessionMessageDateCountsBatch

Input: `sessionIds`.

Output: `data`, an object keyed by every normalised session id whose value is
the date-count object of `getSessionMessageDateCounts`. Unknown sessions map to
`{}`; an empty list yields `data: {}`.

## WeChat Columns Used

- Message tables: `local_id`, `server_id`, `local_type`, `sort_seq`,
  `create_time`, `real_sender_id`, `message_content`, `compress_content`,
  `packed_info_data`, the remaining message columns through `SELECT *` for full
  rows.
- `Name2Id`: `rowid`, `user_name`, for `sender_username` and group sender
  counts.
- `Name2Id` and `sqlite_master` validate table names; `sqlite_master.sql`
  supplies `getTableSchema`.
- `SessionTable`: `username`, `sort_timestamp`, `last_timestamp`, for the
  cross-session media scan.
- `contact`: `username`, `remark`, `nick_name`, for media stream display names.
