# Contacts and Groups

## Scope

This specification defines the contact and group requests of the v2 engine, implemented by
`electron/engine/domains/contacts.ts`. It covers display names, contact summaries, contact
status flags, contact type counts, aliases, friend flags, group membership, group member
nicknames held in the chat-room extension buffer, avatar URLs and head image blobs.

The request names and argument order follow `electron/engine/host/dispatch.ts`. The shapes
below are the values returned inside the `{ success: true, ... }` envelope; an unreadable
database yields `{ success: false, error }` from `EngineContext.guard`.

## Database Files and Columns

| File | Table | Columns used |
|---|---|---|
| `db_storage/contact/contact.db` | `contact` | `username`, `alias`, `encrypt_username`, `remark`, `nick_name`, `local_type`, `flag`, `quan_pin`, `big_head_url`, `small_head_url`, `extra_buffer` |
| `db_storage/contact/contact.db` | `name2id` | `rowid`, `username` |
| `db_storage/contact/contact.db` | `chatroom_member` | `room_id` (a `name2id` rowid), `member_id` (a `name2id` rowid) |
| `db_storage/contact/contact.db` | `chat_room` | `username`, `ext_buffer` |
| `db_storage/head_image/head_image.db` | `head_image` | `username`, `image_buffer` |

`contact.flag` is a 64-bit bitmask. Bit 28 (`0x10000000`) marks a folded chat. Bit 3 (`0x8`)
marks a blocked contact and is used by the type counts only.

`contact.extra_buffer` is a protobuf message. A varint field 12 with a non-zero value marks a
muted chat. Other fields are ignored.

`chat_room.ext_buffer` is a protobuf message whose repeated field 1 holds one member entry.
A member entry holds field 1 as the member username and field 2 as the member's group
nickname, both length-delimited UTF-8 strings. Group nicknames are read from this structure
only; no nickname column exists on `chatroom_member`.

## Shared Conventions

- Every value that reaches SQL is a bound parameter. Username lists are split into chunks of
  at most 500 values and combined per chunk.
- Text columns that are NULL are reported as the empty string; integer columns that are NULL
  are reported as `0`; BLOBs are reported as lowercase hexadecimal.
- Methods that look up contacts by an exact username do not trim or otherwise alter the
  requested value. Only the methods that resolve display names, avatar URLs and head image
  blobs normalise their input, as stated per method.
- Empty and unknown inputs never fail: a missing contact is reported as an empty value, not
  as an error.

## Input Normalisation

Two normalisations occur:

- *trimmed and deduplicated*: each item is converted to text, surrounding whitespace is
  removed, empty results are dropped, and the first occurrence of each value is kept in
  request order. Used by `getDisplayNames`, `getAvatarUrls` and `getHeadImageBuffers`.
- *request order, deduplicated*: each item is converted to text and the first occurrence of
  each value is kept, including the empty string. Used by `getContactStatus`.

All other methods pass request values to SQL unchanged.

## Display Name Resolution

A contact's display name is the first non-empty value among `remark`, `nick_name` and
`alias`, in that order. A contact row that is absent, or whose three name columns are empty,
resolves to the username itself. Stored values are returned unchanged, including leading and
trailing whitespace.

A group whose resolved name is empty or equal to its own username takes a default name built
from its first eight members in `chatroom_member.member_id` order: each member's display name
is resolved, names equal to the member's username or empty are dropped, and the remainder is
joined with the ideographic comma `、`. Group members whose username ends in `@chatroom` are
excluded. If no member contributes a name, the group keeps its username.

## getContact

Request: `username`.

Returns `contact` as an object with exactly the keys `username`, `alias`, `remark` and
`nickName`, taken from the first `contact` row whose `username` equals the requested value.
An unknown username returns an empty object. The `nickName` key is camel case; the other keys
are the column names.

## getContactStatus

Request: `usernames`.

Returns `map` and `rawKeys`. `rawKeys` is the input after request-order deduplication.
`map` has one entry for every value in `rawKeys`, including values without a contact row and
the empty string:

- `isFolded` is true when `contact.flag` has bit 28 set.
- `isMuted` is true when field 12 of `contact.extra_buffer` is a non-zero varint.

A missing row or a NULL `extra_buffer` yields `false` for both fields. The map is empty for
an empty request.

## getContactTypeCounts

Request: none.

Returns `counts` with the integer keys `private`, `group`, `official`, `former_friend` and
`blocked`, computed in one pass over the `contact` table. Rows with a NULL or empty username
are ignored. A 64-bit `flag` is read with the low bits only; all comparisons use
`COALESCE(flag, 0)`.

| Counter | Condition |
|---|---|
| `group` | username ends in `@chatroom` |
| `official` | username starts with `gh_`, `local_type = 1`, username is not `gh_f0a92aa7146c` |
| `blocked` | username is neither a chatroom nor `gh_`, and `flag & 8 = 8` |
| `former_friend` | username is neither a chatroom nor `gh_`, `flag & 8 = 0`, and either (`local_type = 0` with non-empty `quan_pin`) or (`local_type = 3`, `flag ≠ 4`, and any of `quan_pin`, `alias`, `remark` non-empty) |
| `private` | username is neither a chatroom nor `gh_`, `local_type = 1`, `flag & 8 = 0`, and username is not one of `medianote`, `floatbottle`, `qmessage`, `qqmail`, `fmessage` |

The counters are independent: a row may satisfy the conditions of more than one counter only
when the conditions themselves overlap, which the definitions above prevent for the
conditions on username prefix and block bit.

## getContactsCompact

Request: `usernames` (optional).

Returns `contacts`, an array ordered by `contact.rowid`. Rows with a NULL or empty username
are excluded. When `usernames` is absent or empty, every contact row is returned; otherwise
only rows whose username equals one of the requested values.

Each element has the keys `username`, `user_name` (both the username),
`encrypt_username`, `encrypt_user_name` (both always the empty string), `remark`,
`nick_name`, `alias`, `local_type` (integer), `flag` (integer) and `quan_pin`. Text values
default to the empty string and integers to `0`. Two keys are conditional:

- `extra_buffer`: lowercase hex of `contact.extra_buffer`, present only when the buffer is
  non-empty;
- `signature`: the personal signature, length-delimited field 4 of that buffer with
  surrounding whitespace trimmed, present only when non-empty.

These rules were measured against the legacy engine on a real profile (1,076 contacts:
encrypted usernames never returned; 466 rows with an extension buffer; 262 signatures,
seven of them with trailing whitespace or line breaks in the stored field).

## getContactAliasMap

Request: `usernames`.

Returns `map` from username to `contact.alias` for the requested contacts whose alias is
non-empty. Contacts without an alias, unknown usernames and an empty request produce no
entries.

## getContactFriendFlags

Request: `usernames`.

Returns `map` with one boolean per requested value, in request order, after request-order
deduplication; the empty string is skipped. A value is true when its contact row has
`local_type = 1`, and false for a different type or no row.

## getChatRoomExtBuffer

Request: `chatroomId`.

Reads `chat_room.ext_buffer` for the exact username. Returns `extBuffer` as lowercase
hexadecimal when the row exists and the buffer is non-empty; otherwise only `success` is
returned and no `extBuffer` key is present. An unknown chat room is not an error.

## getGroupMemberCount

Request: `chatroomId`.

Returns `count`, the number of `chatroom_member` rows whose `room_id` is the `name2id` rowid
of the exact username. An unknown username yields `0`.

## getGroupMemberCounts

Request: `chatroomIds`.

Returns `map` from username to member count. The count is the number of `chatroom_member`
rows for that room. A requested username that exists in `name2id` without members maps to
`0`; a username absent from `name2id` is omitted. Duplicate requests collapse to one entry.
An empty request yields an empty map.

## getGroupMembers

Request: `chatroomId`.

Returns `members`, one element per `chatroom_member` row of the room, ordered by `member_id`
ascending. Each element has the keys `username` and `avatarUrl`, where `avatarUrl` is the
member's `contact.small_head_url` or the empty string. An unknown room yields an empty array.

## getGroupNicknames

Request: `chatroomId`.

Returns `nicknames`, a map from member username to group nickname parsed from
`chat_room.ext_buffer` as described in "Database Files and Columns". Entries with an empty
nickname are omitted. When a username appears more than once, the last entry wins. A missing
room, an empty buffer or a buffer without member entries yields an empty map.

## getAvatarUrls

Request: `usernames`.

Returns `map` from username to avatar URL with trimmed, deduplicated input. The preferred
value is `contact.big_head_url`; when that is empty, `contact.small_head_url` is used. A
contact whose two URL columns are empty, or that has no row, produces no entry.

## getHeadImageBuffers

Request: `usernames`.

Returns `map` from username to the hexadecimal bytes of `head_image.image_buffer` with
trimmed, deduplicated input. Rows whose buffer is NULL or empty and usernames without a row
produce no entry. An unreadable or missing `head_image.db` is reported through the error
envelope.

## Error Behaviour

Every method runs inside `EngineContext.guard`. A request made without an open account
returns `{ success: false, error: '数据库未连接' }`. A database that cannot be opened or a
query that fails returns the exception message in `error`. `getDisplayNames` is the one
exception: when `contact.db` cannot be read, each requested username resolves to itself, as
the legacy engine did when the contact database was unavailable.
