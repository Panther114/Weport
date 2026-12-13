# Message Search

## Scope

This specification defines `searchMessages`, served by `SearchDomain` in
`electron/engine/domains/search.ts` (argument order in
`electron/engine/host/dispatch.ts`). The rules were measured against the legacy
engine on the synthetic fixture and on a private copy of a real profile
(144,828 indexed messages in four FTS tables).

## Inputs

- `keyword: string`
- `sessionId: string`: empty for every chat
- `limit: number`: default 50
- `offset: number`: default 0
- `beginTimestamp`, `endTimestamp: number`: inclusive Unix-second bounds on
  `create_time`; 0 means unbounded

## Outputs

`{ success: true, messages }`, each message an object whose values are all
strings:

| Field | Source |
|---|---|
| `_session_id` | chat user name, `name2id` row of the index's `session_id` |
| `computed_is_send`, `is_send` | `'1'` when the sender is the account owner, else `'0'`; omitted when the sender is unknown |
| `content` | the indexed text `acontent` |
| `create_time` | `create_time` |
| `local_id` | `message_local_id` |
| `local_type` | full 64-bit `local_type` |
| `real_sender_id` | the index's `sender_id` (a `name2id` row of `message_fts.db`, not of the message shard) |
| `sender_username` | `name2id` row of `sender_id`, or `''` |
| `sort_seq` | `sort_seq` |

## Data Source

WeChat 4.x keeps a searchable copy of text messages and app-message titles in
`db_storage/message/message_fts.db`:

- FTS5 tables `message_fts_v4_<n>` with columns `acontent`, `message_local_id`,
  `sort_seq`, `local_type`, `session_id`, `sender_id` and `create_time`;
- their shadow tables `message_fts_v4_<n>_content` (columns `c0` to `c6` in that
  order), which hold the rows;
- `name2id(username)`, whose rowids are the index's session and sender ids.

The FTS5 tables use WeChat's private `MMFtsTokenizer`, which cannot be loaded
outside WeChat, so the engine reads the `_content` shadow tables directly. For a
text message `acontent` equals the decoded message text without the group
sender prefix; for an app message it is the title (measured: 6,308 text and 592
app messages, all equal). No message shard is read.

## Matching and Order

- A message matches when `acontent` contains the keyword, ignoring ASCII case
  (`instr(lower(acontent), lower(keyword))`). Characters other than ASCII
  letters are compared exactly.
- The keyword is literal. The legacy engine built an unescaped LIKE pattern, so
  `%` and `_` matched any text; this is a documented fix.
- A message indexed in more than one table (the same session and local id) is
  returned once.
- Results are ordered by `sort_seq` descending, then session id and local id,
  and `offset` and `limit` select a slice of that list.

The legacy engine returned the same set of messages, but filled each page
unevenly from the FTS tables, so its pages were not slices of one list: a
five-row page was not the start of a fifty-row page. v2 pages one ordered list.
The real-profile replay checks every legacy row against v2's full result.

## Edge Cases

- An empty keyword, a missing `message_fts.db` or a `sessionId` absent from the
  index's `name2id` yields `messages: []`.
- A zero or invalid `limit` becomes 50; a negative `offset` becomes 0.

## Columns Used

`message_fts_v4_<n>_content(c0 … c6)`, `name2id(rowid, username)`.
