# Media, Emoticon and Moments Reads

## Scope

This specification defines the media domain of the v2 engine: voice records, hardlink
resolution, emoticon lookups and Moments reads. It follows the host protocol
(`host-protocol.md`): every method returns an envelope `{ success: true, ... }` or
`{ success: false, error }`, and every value that originates in SQLite keeps the legacy
string encoding where a row is returned. All methods require an open account and answer
`数据库未连接` otherwise.

Databases used, relative to the account's `db_storage` directory:

| Data | File | Tables |
|---|---|---|
| Voice records | `message/media_<n>.db` | `VoiceInfo`, `Name2Id` |
| Media metadata | `hardlink/hardlink.db` | `image_hardlink_info_v4`, `video_hardlink_info_v4`, `dir2id` |
| Emoticons | `emoticon/emoticon.db` | `kNonStoreEmoticonTable`, `kStoreEmoticonCaptionsTable` |
| Moments | `sns/sns.db` | `SnsTimeLine` |

Table names are read from `sqlite_master`; a missing database or table yields an empty
successful result rather than an error.

## Voice Record Lookup

### Inputs

`getVoiceData(sessionId, createTime, candidates, localId, svrId)`

- `sessionId`: chat identifier; it participates in the search only through `candidates`.
- `createTime`: Unix seconds of the voice message, 0 when unknown.
- `candidates`: sender usernames to try, in order (sender, session, account owner).
- `localId`: message `local_id`, 0 when unknown.
- `svrId`: message `server_id`, 0 when unknown.

### Outputs

`{ success: true, hex }` where `hex` is the lowercase hexadecimal form of `voice_data`,
or `{ success: true }` without `hex` when no record matches.

### Lookup Order

Within each `media_<n>.db`, in file-name order:

1. `svr_id` together with the `chat_name_id` of each candidate, in candidate order;
2. `svr_id` alone;
3. `local_id`, `create_time` and the candidate's `chat_name_id` when `localId` is
   positive and `createTime` is positive;
4. `create_time` together with the candidate's `chat_name_id`, rows ordered by
   `local_id`, first row only;
5. `create_time` alone when no candidate resolved to a `Name2Id` row.

The first match wins. A `svr_id` above the signed 64-bit range is bound as its signed
two's-complement value, which is how SQLite stores it.

### Columns Used

`VoiceInfo(chat_name_id, create_time, local_id, svr_id, voice_data)`,
`Name2Id(rowid, user_name)`.

### Edge Cases

- Unknown `sessionId` or `candidates`: no match, successful empty result.
- `svrId` of 0 and `createTime` of 0: no match.
- A database without `VoiceInfo` or `Name2Id` is skipped.

### Batch Form

`getVoiceDataBatch(requests)` with requests `{ session_id, create_time, local_id, svr_id,
candidates }`. Returns `{ success: true, rows }` where `rows[i]` is `{ index: i }` or
`{ index: i, hex }`. A non-array argument returns `参数错误: requests 必须是数组`.

## Media Schema Summary

### Inputs

`getMediaSchemaSummary(dbPath)`

### Outputs

`{ success: true, data }` with the resolved names of the voice table and its role
columns: `voice_table`, `data_col`, `chat_name_id_col`, `time_col`, `local_id_col`,
`svr_id_col`, `name2id_table`. A role with no matching column is omitted. `data` is `{}`
when the database is missing or has no `VoiceInfo` table.

### Resolution

The first table whose name starts with `VoiceInfo` (case-insensitive) is the voice table;
the first whose name starts with `Name2Id` is the name table. Column roles are chosen
case-insensitively from ordered candidate lists:

- data: `voice_data`, `voicebuf`, `voice_data_blob`, `data`, `buf`;
- chat id: `chat_name_id`, `chatnameid`, `chat_nameid`;
- time: `create_time`, `createtime`, `time`;
- local id: `local_id`, `localid`, `msg_local_id`, `msglocal_id`;
- server id: `svr_id`, `svrid`, `msg_svr_id`, `server_id`, `serverid`;
- user name: `user_name`, `username`.

### Edge Cases

- Empty `dbPath` selects the first `media_<n>.db` of the account.
- A path outside the account is opened read-only with the account key when available.

## Image Hardlink Resolution

### Inputs

`resolveImageHardlink(md5, accountDir)`

### Outputs

`{ success: true, data }` with `hardlink_db_path`, `dir1`, `dir2`, `file_name` and
`full_path` (strings) when a row exists and its file is present on disk; `data` is `{}`
otherwise. An empty `md5` returns `{ success: false, error: 'md5 为空' }`.

### Resolution

The image table is the lexicographically greatest table whose name starts with
`image_hardlink_info`. The row is selected by `lower(md5) = lower(?)`. `dir2` is resolved
to a username through the first `dir2id`-prefixed table. The candidate path is
`<account>/msg/attach/<username>/<dir1>/Img/<file_name>`; when `dir1` has six or eight
digits, `YYYY-MM` and `YYYY-MM-DD` forms are tried as well. `full_path` is the first
candidate that exists.

### Columns Used

`image_hardlink_info_v4(md5, dir1, dir2, file_name)`, `dir2id(rowid, username)`.

### Edge Cases

- Missing account directory, database, table, row, `dir2id` entry or file: `data` is `{}`.
- `accountDir` may be an account root or a `db_storage` directory; empty selects the open
  account.

### Batch Form

`resolveImageHardlinkBatch(requests)` with requests `{ md5, accountDir }`. Returns
`{ success: true, rows }`; each row is `{ index, md5, success: true, data }`, or
`{ index, md5: '', success: false, error: 'md5 为空' }` for an empty md5. A non-array
argument returns `参数错误: requests 必须是数组`.

## Video Hardlink Resolution

### Inputs

`resolveVideoHardlinkMd5(md5, dbPath)`

### Outputs

`{ success: true, data }` with `db_path`, `file_name` and `resolved_md5` when the table
holds a row for the md5; `data` is `{}` otherwise. An empty `md5` returns
`{ success: false, error: 'md5 为空' }`.

### Resolution

The video table is the lexicographically greatest table whose name starts with
`video_hardlink_info`. The row is selected by `lower(md5) = lower(?)`; `resolved_md5` is
the stored md5 in lowercase and `db_path` is the database file actually read. `dbPath`
selects the database; an empty value, or one that does not exist, selects the account's
`hardlink.db`.

### Columns Used

`video_hardlink_info_v4(md5, file_name)`.

### Edge Cases

- Missing database, table or row: `data` is `{}`.
- The file on disk is not checked; the caller validates it.

### Batch Form

`resolveVideoHardlinkMd5Batch(requests)` with requests `{ md5, dbPath }`. Row and error
shapes equal the image batch form, with `dbPath` in place of `accountDir`.

## Emoticon URL Lookup

### Inputs

`getEmoticonCdnUrl(dbPath, md5)`

### Outputs

`{ success: true, url }` when a non-empty `cdn_url` is found, otherwise
`{ success: true }`.

### Resolution

The database is `dbPath` when it exists, else the account's `emoticon/emoticon.db`. The
first `kNonStoreEmoticonTable`-prefixed table is queried by `md5 = ? COLLATE NOCASE`;
when that yields no value, the same table is queried by `lower(hex(md5)) = lower(?)` to
cover BLOB storage.

### Columns Used

`kNonStoreEmoticonTable(md5, cdn_url)`.

### Edge Cases

- Missing database or table: successful result without `url`.
- Empty or unknown md5: successful result without `url`.

## Emoticon Caption Lookup

### Inputs

`getEmoticonCaption(dbPath, md5)` and `getEmoticonCaptionStrict(md5)`

### Outputs

`{ success: true, caption }` when a non-empty caption is found, otherwise
`{ success: true }`.

### Resolution

Both methods query the first `kStoreEmoticonCaptionsTable`-prefixed table with
`md5_ = ? COLLATE NOCASE LIMIT 1` and return `caption_`. The non-strict method uses
`dbPath` when it exists and the account's emoticon database otherwise; the strict method
always uses the account's `emoticon/emoticon.db`.

### Columns Used

`kStoreEmoticonCaptionsTable(md5_, caption_)`.

### Edge Cases

- Missing database, table or row: successful result without `caption`.
- Captions are not translated; the row language is not filtered.

## Moments Timeline

### Inputs

`getSnsTimeline(limit, offset, usernames, keyword, startTime, endTime)`

- `limit`: page size; a non-positive or missing value means 20.
- `offset`: rows to skip inside the filtered set; negative means 0.
- `usernames`: author filter; empty or absent means every author.
- `keyword`: case-insensitive substring of `contentDesc`; empty means no filter.
- `startTime`, `endTime`: inclusive Unix-second bounds, 0 meaning unbounded.

### Outputs

`{ success: true, timeline }`. Each entry has `id`, `tid`, `username`, `nickname`,
`createTime` (number), `contentDesc`, `type` (number), `media`, `likes`, `comments` and
`rawXml`.

### Post Time

`createTime` is derived from the record id, not from the XML `<createTime>` element:
`floor((tid >> 23) / 1000)`. The low 23 bits are a sequence and the upper bits are
milliseconds. A negative (two's-complement) tid is first read as unsigned 64-bit. The
recorded legacy value 882148742 for tid 7400000000000000003 follows from this rule; the
XML value 1765391400 does not, because the synthetic fixture's tid does not encode the
XML time.

### Ordering and Paging

Rows are read in descending `tid` order, which is descending `createTime`. The author,
time and keyword filters are applied before `offset` and `limit`. When `startTime` is
positive, reading stops at the first post older than it.

### XML Parsing

`content` is a `TimelineObject` document. `rawXml` is the exact text between the
`<TimelineObject>` open and close tags (the XML declaration and the root element's own
tags are excluded). Elements and attributes are matched case-insensitively; CDATA
sections and the predefined entities are decoded in text values.

- `id`: `<id>`, falling back to the tid string.
- `username`: the `user_name` column, falling back to `<username>`.
- `nickname`: `<nickname>`, else empty.
- `contentDesc`: `<contentDesc>`, else empty.
- `type`: `<type>` of the first `<media>` element; 0 when there is no media.
- `media`: one entry per `<media>` under `<ContentObject><mediaList>` with keys `url`,
  `thumb`, `md5`, `token`, `key` and `encIdx`. `url` and `thumb` are the exact inner XML
  of those elements; the remaining values are the corresponding attributes of `<url>`,
  falling back to `<thumb>`. A `<livePhoto>` block adds a `livePhoto` object of the same
  shape.
- `likes`: nicknames of `<user_comment>` entries inside `<like_user_list>`.
- `comments`: objects `{ id, nickname, content, refCommentId, refNickname }` from
  `<user_comment>` entries inside `<comment_user_list>`, with `emojis` added when
  `<emojiinfo>` blocks exist. `refCommentId` of `0` is normalised to empty; an absent
  `refNickname` is resolved from another comment by the referenced username.

### Columns Used

`SnsTimeLine(tid, user_name, content)`.

### Edge Cases

- Missing `sns.db` or `SnsTimeLine`: `timeline` is empty.
- Malformed content still produces an entry with empty derived fields.
- A `limit` larger than the remaining rows returns the remaining rows.

## Moments Annual Statistics

### Inputs

`getSnsAnnualStats(beginTimestamp, endTimestamp)`

### Outputs

`{ success: true, data }` with `totalPosts` (number), `typeCounts` (object from type to
count), `topLikers` and `topLiked` (arrays of `{ username, count }`, at most five each).
Empty results use `[]` and `{}`.

### Computation

All `SnsTimeLine` rows are visited once; the post time is derived from `tid` as in the
timeline. Posts outside the inclusive bounds are ignored. `typeCounts` counts the media
type of each post. `topLikers` counts, per liker username, the likes the liker gave;
`topLiked` counts, per author, the likes received. Both rankings sort by count descending
then username ascending.

### Columns Used

`SnsTimeLine(tid, user_name, content)`.

### Edge Cases

- Bounds of 0 are unbounded.
- Rows without a `TimelineObject` root contribute a post of type 0 and no likes.

## Moments Authors

### Inputs

`getSnsUsernames()`

### Outputs

`{ success: true, usernames }`: the distinct non-empty `user_name` values, ascending.

### Columns Used

`SnsTimeLine(user_name)`.

### Edge Cases

- Empty or missing table: empty array.

## Moments Export Statistics

### Inputs

`getSnsExportStats(myWxid)`

### Outputs

`{ success: true, data }` with `totalPosts` (all rows), `totalFriends` (distinct
`user_name` values) and `myPosts` (rows of `myWxid`), the last being `null` when
`myWxid` is empty.

### Columns Used

`SnsTimeLine(user_name)`.

### Edge Cases

- Missing table: all counts 0 and `myPosts` `null` or 0 according to the input.
- `myWxid` is matched exactly; no suffix cleaning is applied.

## Moments Post Deletion

### Inputs

`deleteSnsPost(postId)`

### Outputs

`{ success: true }`.

### Resolution

The row whose `tid` equals the decimal `postId` is removed from `SnsTimeLine` through
the writable connection; the writer is released afterwards so the change is
checkpointed. A non-numeric or empty id, or a missing database, leaves the account
unchanged and still returns success.

### Columns Used

`SnsTimeLine(tid)`.
