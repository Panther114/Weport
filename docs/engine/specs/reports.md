# Report Statistics

## Scope

This specification defines the report aggregates served by `ReportsDomain` in
`electron/engine/domains/reports.ts`. They answer the host requests
`getAvailableYears`, `getAggregateStats`, `getAnnualReportStats`,
`getAnnualReportExtras`, `getDualReportStats`, `getGroupStats` and
`getMyFootprintStats` (argument order in `electron/engine/host/dispatch.ts`).
Every method returns an envelope `{ success: true, data }` or
`{ success: false, error }`.

## Common Conventions

### Message Tables and Columns

A chat's messages are read from the `Msg_<md5(username)>` tables located by
`MessageTables.tablesFor`. Each table is queried with SQL aggregates over
`create_time` expressions; no message row is loaded individually except for
the text-bearing columns described under `getDualReportStats` and
`getMyFootprintStats`. Table names come only from `MessageTables`; every
constant in a `WHERE` clause is a bound parameter.

Columns used: `create_time`, `local_type`, `real_sender_id`, `local_id`,
`message_content`, `WCDB_CT_message_content`, `source`. Sender identifiers are
resolved through the shard's `Name2Id` table (`rowid`, `user_name`).
Message text with `WCDB_CT_message_content = 4` is a zstd frame and is
decompressed before word or phrase analysis.

### Message Type

`local_type` is a 64-bit value; the report keys use its low 32 bits (the
message type), for example `1` text, `3` image, `34` voice, `43` video,
`47` sticker, `49` app message, `10000` system and `10002` system notice.
The high 32 bits of an app message hold its subtype; subtype `57` is a quoted
reply.

### Time Range

`beginTimestamp` and `endTimestamp` are Unix seconds. Inputs are normalised in
this order: non-positive or non-finite values become `0`; values above
`10^12` are treated as milliseconds and divided by 1000; the result is
truncated and clamped to `[0, 2147483647]`. A zero end becomes the current
time. When the begin is positive and the end precedes it, the end becomes the
begin. The range is inclusive: `create_time >= begin` and `create_time <= end`;
a zero begin imposes no lower bound.

### Calendar Buckets

Day, month, year, weekday and hour buckets use the process's local time zone,
as the legacy host did (its C runtime's local time). The goldens are recorded
and replayed with `TZ=UTC`; the real-profile replay runs both engines in the
machine zone. Weekdays are returned as `0` Sunday through
`6` Saturday. Hour buckets are `0`–`23`. Heatmaps are indexed
`heatmap[weekdayMondayFirst][hour]`, where Monday is row `0` and Sunday is
row `6`.

### Session Identity

The account owner is the account's wxid, the same identity every other domain
uses (`AccountLayout`); `getMyFootprintStats` accepts an explicit `myWxid`.
A message is
*sent* when its resolved sender equals that owner name and *received*
otherwise. When no sender of a session resolves to the owner, direction is
unknown: `sent` is `0`, `received` equals the total, and direction-dependent
structures (`conversation`, `initiative`, `response`, phrases) are empty.

### Session Lists

Session identifiers are trimmed, de-duplicated and processed in the given
order. Identifiers without a message table contribute nothing. `IN (...)` lists
are never built; each session is queried separately.

## getAvailableYears

### Inputs

- `sessionIds: string[]`.

### Outputs

`data` is a descending array of distinct calendar years that contain at least
one message of the selected sessions. Year values are integers.

### Edge Cases

- An empty or all-unknown session list yields `[]`.
- Years are derived with the common calendar buckets; messages at the same
  instant cannot appear in two years.

### Columns

`create_time` grouped by hourly bucket per message table.

## getAggregateStats

### Inputs

- `sessionIds: string[]`
- `beginTimestamp: number`
- `endTimestamp: number`

### Outputs

`data` contains:

| Field | Meaning |
|---|---|
| `total` | messages in range |
| `sent` | messages whose sender is the account owner |
| `received` | messages not sent by the owner |
| `firstTime` | smallest `create_time`, or `0` |
| `lastTime` | largest `create_time`, or `0` |
| `typeCounts` | message-type count keyed by decimal low 32 bits |
| `hourly` | count keyed by hour of day |
| `weekday` | count keyed by weekday |
| `daily` | count keyed by `YYYY-MM-DD` |
| `monthly` | count keyed by `YYYY-MM` |
| `sessions` | per-session objects, only for sessions with messages |
| `idMap` | merged `Name2Id` map, decimal row id to user name |

A session object holds `total`, `sent`, `received`, `lastTime`, `monthly`
keyed by month number without a leading zero, and `senders` keyed by the
decimal `real_sender_id`. The `idMap` is built by reading every message
shard's `Name2Id` in shard file-name order; a later shard overrides an
identifier registered by an earlier shard, also when the later name is empty
(measured).

### Edge Cases

- No sessions or no matching messages yields zero totals, empty distributions
  and empty `sessions`; `idMap` is empty when the input list is empty.
- A session without messages is omitted from `sessions`.
- Messages outside the inclusive range are ignored.

### Columns

`create_time`, `local_type`, `real_sender_id`; `Name2Id.rowid`,
`Name2Id.user_name`.

## getAnnualReportStats

### Inputs

- `sessionIds: string[]`
- `beginTimestamp: number`
- `endTimestamp: number`

### Outputs

`data` contains `total`, `daily` (keyed `YYYY-MM-DD`) and `sessions`. Each
session object contains only `total`, `sent`, `received` and `monthly` keyed
by month number. The values are the same computations as `getAggregateStats`;
the distributions absent from this response are not returned.

### Edge Cases

- The same range, session filtering and empty-input rules as
  `getAggregateStats` apply.
- A session without messages is omitted.

### Columns

`create_time`, `real_sender_id`.

## getAnnualReportExtras

### Inputs

- `sessionIds: string[]`
- `beginTimestamp: number`
- `endTimestamp: number`
- `peakDayBegin: number`
- `peakDayEnd: number`

### Outputs

`data` contains:

| Field | Meaning |
|---|---|
| `heatmap` | 7 × 24 message counts, Monday first |
| `midnight` | per session, messages in hours `0`–`5` |
| `peakDay` | per session, messages inside the peak-day window |
| `streak` | longest consecutive-day run: `{ sessionId, days, startDate, endDate }` |
| `conversation` | per session `{ initiated, received }` conversation starts |
| `response` | per session `{ avg, fastest, count }` reply delays in seconds |
| `topPhrases` | repeated phrases of the owner: `{ phrase, count }[]` |

The rules below were measured against the legacy host on a real profile (six
private chats and four groups, 12k–25k messages each).

- A conversation start is the first message of a burst; bursts are separated
  by more than one hour. `conversation` lists only sessions the owner started
  at least once. The legacy host walked each shard separately, so a chat
  spanning two shards gained one start at the boundary (seen in one of ten
  chats); v2 walks the merged stream.
- A reply is an owner message directly after another sender's message, with a
  delay greater than zero and below 24 hours, whether or not the gap also
  starts a new conversation.
- `avg` is the mean delay with six significant digits.
- Phrases: see "Phrases" under `getDualReportStats`. `topPhrases` keeps the
  owner's phrases with a count of at least 2, at most 32.

### Edge Cases

- An empty session list yields `data: {}`.
- With no messages the heatmap is 7 × 24 zeros, the per-session maps are empty,
  `streak` is `{ sessionId: '', days: 0, startDate: '', endDate: '' }` and the
  list fields are empty arrays.
- `peakDayBegin` and `peakDayEnd` are normalised like every other timestamp;
  a non-positive window yields an empty `peakDay`.
- The longest streak is the first session reaching the maximum day count.
  Dates are `YYYY-MM-DD`.

### Columns

`create_time`, `real_sender_id`, `local_type`, `local_id`,
`message_content`, `WCDB_CT_message_content`.

## getDualReportStats

### Inputs

- `sessionId: string`
- `beginTimestamp: number`
- `endTimestamp: number`

### Outputs

`data` contains:

| Field | Meaning |
|---|---|
| `counts` | `total`, `words`, `image`, `voice`, `emoji` |
| `monthly` | count keyed by month number |
| `heatmap` | 7 × 24 counts, Monday first |
| `streak` | `{ days, startDate, endDate }` for this chat |
| `initiative` | `{ initiated, received }` conversation starts |
| `response` | `{ avg, fastest, slowest, count }` reply delays in seconds |
| `phrases` | repeated phrases from either side |
| `myPhrases` | repeated phrases from the owner |
| `friendPhrases` | repeated phrases from the other side |
| `emojis` | reserved; the reference host returns an empty list |

`image`, `voice` and `emoji` count message types `3`, `34` and `47`.
`initiative` and `response` follow the conversation and reply rules of
`getAnnualReportExtras`.

### Word Count

`counts.words` covers text messages (type `1`) from both senders. Every CJK
ideograph is one word, and every other run of non-whitespace characters is one
word. On English text this equals the legacy count (the fixture's 44 words);
on Chinese chats the legacy host's unpublished tokeniser gave other values
that no tested rule reproduced (whitespace tokens, characters, bytes, CJK plus
Latin runs and their per-sender subsets), so this rule is v2's own.

### Phrases

A text message contributes its whole text, with whitespace runs collapsed to
one space and the ends trimmed, when that text:

- has 2 to 26 characters (the legacy limit lies between 26 and 29: 26 was the
  longest phrase seen, 30 the shortest excluded);
- is not punctuation or symbols alone;
- does not start with `[` (a sticker code) and contains no `http` or `<`.

`phrases`, `myPhrases` and `friendPhrases` hold up to 50 entries with any
count, by count descending. Equal counts are ordered by code unit; the legacy
host used hash order and cut the list inside a tie, so the members of the
lowest count can differ. A few legacy phrases occur in no message text and
come from a transformation that was not identified; the real-profile replay
accepts that difference (`realDifferences` in `docs/engine/differences.json`).
The service layer derives exclusive phrases from these lists.

### Edge Cases

- An unknown session yields zero counts, empty distributions, a 7 × 24 zero
  heatmap, a zero-day streak and zero direction statistics.
- With no owner-identifiable sender, `initiative` and `response` are zero and
  phrase lists are empty.
- The inclusive range and timestamp normalisation are shared with the other
  methods.

### Columns

`create_time`, `local_type`, `real_sender_id`, `message_content`,
`WCDB_CT_message_content`.

## getGroupStats

### Inputs

- `chatroomId: string`
- `beginTimestamp: number`
- `endTimestamp: number`

### Outputs

`data` contains `total`, `sent`, `received`, `typeCounts`, `hourly`,
`idMap: {}` and `sessions`. When the chat room has message tables,
`sessions[chatroomId]` is present, with zero counts if the range selects no
message (measured), and contains `total`, `sent`, `received` and `senders` keyed by sender user name
(not by numeric id, unlike `getAggregateStats`). `idMap` is always an empty
object because sender names are already resolved.

### Edge Cases

- An unknown chat room, or one without message tables, yields zero totals,
  empty distributions and empty `sessions`.
- Senders whose `Name2Id` user name is empty or missing are left out of
  `senders`; their messages still count in the totals (measured: real shards
  hold one such row each).
- The inclusive range and timestamp normalisation are shared with the other
  methods.

### Columns

`create_time`, `local_type`, `real_sender_id`; `Name2Id.rowid`,
`Name2Id.user_name`.

## getMyFootprintStats

### Inputs

- `options.beginTimestamp`, `options.endTimestamp`: optional seconds.
- `options.myWxid`: owner identifier; when empty the derived owner is used.
- `options.privateSessionIds`, `options.groupSessionIds`: optional string
  arrays, trimmed, de-duplicated and filtered by shape (a group id ends with
  `@chatroom`).
- `options.mentionLimit`, `options.privateLimit`: non-negative limits;
  `0` means unlimited.
- `options.mentionMode`: accepted and ignored except for the default
  `text_at_me` selection.

### Outputs

`data` contains `summary`, `private_sessions`, `mentions`, `mention_groups`
and `diagnostics`.

- `summary`: `private_inbound_people`, `private_outbound_people`,
  `private_replied_people`, `private_reply_rate` (percentage with one decimal),
  `mention_count`, `mention_group_count`.
- `private_sessions`: one object per private session with
  `session_id`, `incoming_count`, `outgoing_count`, `replied`,
  `first_incoming_ts`, `first_reply_ts`, `latest_ts`, `anchor_local_id`,
  `anchor_create_time`.
- `mentions`: one object per group text message that mentions the owner, with
  `session_id`, `local_id`, `create_time`, `sender_username`,
  `message_content`, `source`.
- `mention_groups`: per group `session_id`, `count`, `latest_ts`.
- `diagnostics`: `truncated`, `scanned_dbs` (number of message shard files),
  `elapsed_ms` (wall-clock duration of the call), `mention_truncated`,
  `private_truncated`. `scanned_dbs` equals the legacy value on the fixture;
  on a real profile the legacy host reported more, for no identified reason.

A private session counts a message as incoming when its sender is not the
owner and outgoing otherwise. It is replied when it has both kinds; its first
reply is the first outgoing message after the first incoming message. A
mention requires the message `source` to list the owner in an `atuserlist`
element and the message not to be sent by the owner.

### Edge Cases

- Without explicit session lists the result is empty: no private sessions, no
  mentions, zero summary. `scanned_dbs` still reports the shard count.
- Unknown session identifiers are ignored.
- A zero limit does not truncate; a positive limit truncates the
  corresponding list and sets its truncated flag. `truncated` is the
  disjunction of both flags.
- A non-positive end does not impose an upper bound.
- `diagnostics.elapsed_ms` is a timing placeholder; callers do not read it and
  its value carries no meaning.

### Columns

`create_time`, `local_type`, `real_sender_id`, `local_id`, `message_content`,
`WCDB_CT_message_content`, `source`, `WCDB_CT_source`; `Name2Id.rowid`,
`Name2Id.user_name`.
