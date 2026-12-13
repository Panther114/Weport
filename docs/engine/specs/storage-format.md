# WeChat 4.x Storage Format

This specification records the facts about the WeChat 4.x local database layout that the
Weport engine relies on. Every statement was observed on a real account (Windows, WeChat
4.2.1.52, December 2026) by the aggregate census scripts in `scripts/engine/`, which read
counts and schema only. The full schema is in `docs/engine/wechat-schema.json`.

## Account Layout

- Account directory: `<WeChat data root>/<wxid folder>/`. The folder name is the account
  wxid, optionally followed by `_` and four hexadecimal characters.
- Databases live under `db_storage/`, in one folder per area: `session/session.db`,
  `contact/contact.db`, `contact/contact_fts.db`, `message/message_<n>.db`,
  `message/biz_message_<n>.db`, `message/media_<n>.db`, `message/message_fts.db`,
  `message/message_resource.db`, `hardlink/hardlink.db`, `head_image/head_image.db`,
  `sns/sns.db`, `emoticon/emoticon.db`, `favorite/favorite.db`, `general/general.db`,
  `bizchat/bizchat.db`, `chatbot/chatbot_message.db`, `solitaire/solitaire.db`,
  `migrate/unspportmsg.db`, `third_app_icon/third_app_icon.db`.
- Every database runs in WAL mode. Recent rows are usually only in the `-wal` file, so a
  reader must include committed WAL frames.

## Encryption

- Format: SQLCipher 4 with page size 4096, PBKDF2-HMAC-SHA512 with 256,000 iterations,
  HMAC-SHA512 page authentication and 80 reserved bytes per page. The first 16 bytes of
  page 1 are the salt.
- One 32-byte account key (stored as 64 hexadecimal characters) opens every database. It is
  a passphrase given as raw bytes: SQLite3 Multiple Ciphers settings
  `cipher='sqlcipher'`, `legacy=4`, `hexkey='<64 hex>'`.
- A per-database page key is `PBKDF2-SHA512(accountKey, salt, 256000, 32 bytes)` and opens
  that database alone with `key="x'<64 hex page key><32 hex salt>'"`.

## Chat Messages

- A chat's messages are in table `Msg_<md5(username)>`, where the hash is the lowercase hex
  MD5 of the chat username. A chat can have tables in several `message_<n>.db` shards.
  Business accounts use `biz_message_<n>.db` with the same layout.
- Columns: `local_id` (primary key), `server_id`, `local_type`, `sort_seq`,
  `real_sender_id`, `create_time` (Unix seconds), `status`, `upload_status`,
  `download_status`, `server_seq`, `origin_source`, `source`, `message_content`,
  `compress_content`, `packed_info_data`, `WCDB_CT_message_content`, `WCDB_CT_source`.
- `local_type` is a 64-bit value. The low 32 bits are the message type. For type 49 (app
  message) the high 32 bits are the app subtype. Observed types: 1 text, 3 image, 34 voice,
  42 contact card, 43 video, 47 sticker, 48 location, 49 app message, 50 call, 10000 system,
  11000 system notice. Observed type-49 subtypes: 1, 4, 5 (link), 6 (file), 8, 17,
  19 (chat record), 33 (mini program), 36, 51 (channels), 53, 57 (quote), 62 (pat), 63,
  76 (music), 87, 2000 (transfer), 2001 (red packet).
- `WCDB_CT_message_content = 4`: `message_content` is a BLOB holding standard zstd
  (magic `28 b5 2f fd`). `0`: plain TEXT. Plain text is used mainly for type 1 and 10000.
  Rows without compression metadata (`NULL`) also occur for type 10000.
- `real_sender_id` is the `rowid` of the sender in the same shard's `Name2Id`
  (`user_name`). The account owner is present in each shard's `Name2Id`.
- Group chats: content of messages that others sent starts with `<sender username>:\n`. The
  owner's own messages carry no prefix. Private chats carry no prefix.
- `status`: 2 marks an owner-sent message. Others' messages mostly carry 3 or 4. 0, 5 and
  10 also occur rarely.

## Media

- Voice: `message/media_<n>.db` table `VoiceInfo` (`chat_name_id`, `create_time`,
  `local_id`, `svr_id`, `voice_data` SILK bytes, `data_index`). `chat_name_id` refers to
  that database's `Name2Id`.
- Images, videos, files: `hardlink/hardlink.db` tables `image_hardlink_info_v4`,
  `video_hardlink_info_v4`, `file_hardlink_info_v4` (`md5_hash`, `md5`, `type`, `file_name`,
  `file_size`, `modify_time`, `dir1`, `dir2`, `extra_buffer`). `dir2id` maps directory ids.
- Avatars: `head_image/head_image.db` table `head_image` (`username`, `md5`,
  `image_buffer`, `update_time`).

## Contacts, Sessions, Moments

- `contact/contact.db`: `contact` (username, alias, remark, nick_name, head URLs,
  `local_type`, flags, `extra_buffer`), `chat_room` (`username`, `owner`, `ext_buffer`),
  `chatroom_member` (`room_id`, `member_id`, both `name2id` rowids), `name2id`,
  `contact_label`, `chat_room_info_detail`.
- `session/session.db` `SessionTable`: one row per chat (`username`, `unread_count`,
  `summary`, `last_timestamp`, `sort_timestamp`, `last_msg_type`, `last_msg_sender`, ...).
- `sns/sns.db` `SnsTimeLine` (`tid`, `user_name`, `content` XML, `pack_info_buf`).

## Legacy Engine Artifacts in Users' Databases

Accounts that used Weport 1.x with anti-recall or Moments protection contain objects the
legacy engine installed. The v2 engine must recognise them so that it can upgrade or
remove them:

- Tables `_weflow_anti_revoke_deleted_cache` and `_weflow_anti_revoke_pending` in message
  shards.
- Triggers `anti_revoke_capture_delete_Msg_<md5>` and `anti_revoke_block_insert_Msg_<md5>`
  on chat tables.
- Trigger `block_delete_SnsTimeLine` on `SnsTimeLine`.
