# Weport v1.3.5 MCP integration for Evernight 0.5.3

Use the existing authenticated Streamable HTTP endpoint. Read the JSON in the first text content block. Legacy timestamps, IDs, message codes and response arrays remain available.

## Search index freshness

The listing, retrieval and search tools report `lastSyncedAt`, the current account's last committed **search index** timestamp, or `null` if unknown. It is not the time a request arrived. Direct database tools do not need the search index. The `source` field distinguishes a known historical snapshot from the database connection. Weport cannot force the phone to deliver a message to desktop WeChat.

For a missing result, use the full-account client's existing search tool with a refresh request.

```json
{"name":"search_messages","arguments":{"keyword":"deadline","refresh":true}}
```

The call awaits reconciliation, then searches. Allow time for a full scan. Busy, cancelled, partial and snapshot refreshes report failure. Check `success`, `indexedThrough`, `indexStale`, `coverage.complete` and `truncated` before treating zero matches as meaningful. A timestamp describes the indexed database snapshot, not the timestamp of the newest message. Ordinary searches still work without a refresh.

Limited client grants expose four tools: `list_sessions`, `get_messages`, `search_messages` and, from v1.3.5, `get_message_image`. They can inspect search coverage, but cannot initiate an account-wide rebuild or request local files by path. Refresh with an authorized full-account client, then repeat the scoped search.

## Privacy filters

A client grant remains subject to the current account’s privacy locks. Locked chats are omitted from session pages, including pages requested with an existing cursor. Locked messages are omitted from message and search results. An image request for a locked message returns an error before media access. The request timestamp must match the stored message time in Unix seconds.

Locks apply to future reads. Copies already returned to an external client, prior exports and existing conversation transcripts remain outside the scope of this filter.

## Paging and message fields

| Tool | Request and continuation |
| --- | --- |
| list_sessions | Use a limit up to 500 and pass nextCursor as cursor on the same MCP session until null. A cursor is single-use, expires after five minutes and pins the original order by descending activity then ascending ID. Up to eight walks can coexist. Without a limit the full list is returned. Out-of-scope activity is excluded from scoped sorting. |
| get_messages | Pass nextOffset as offset until null. Source rows can be filtered, so never add the returned array length. Check success before treating null as exhaustion. |
| search_messages | hits and messages expose typeName and timestamp. indexedThrough and lastSyncedAt describe the generation that produced the hits. |
| get_contact_rankings | Use offset and limit up to 500 per page. Follow nextOffset until null. Rows include lastMessageTimeIso. Rankings may change while paging. |
| get_contacts and get_group_members | Existing lookup arguments and result fields remain intact. Both include the index timestamp. |

ISO 8601 fields use UTC (`Z`). Message timestamps are also available as `createTimeIso` or `tsIso`, and session activity as `lastTimestampIso`. For example, `localType: 25769803825` has `typeName: "file"`.

Image captions are returned when present in supported message metadata. For local text attachments set `includeAttachmentText: true` on full-account `get_messages`. Only downloaded, digest-verified UTF-8 TXT, Markdown, CSV, TSV, log and JSON files are eligible. The limit is eight attempts and 256 KiB per page. Missing or unverified files keep their original metadata. No OCR, PDF or Office conversion is performed.

## Pictures (v1.3.5, Evernight WePort plugin 0.3)

`get_message_image` returns the picture of one image message. Pass `sessionId`, and `localId` (or `localIdRaw`) and `createTime` from an image row of `get_messages` (`localType` 3, `typeName: "image"`). `maxEdge` (256–2560, default 1600) limits the longest edge; pictures are never enlarged and are re-encoded as JPEG.

On success the result content is an `image` item followed by the text `{"success":true}`. On failure the result has `isError: true` and the text `{"success":false,"error":"…"}`, where `error` is a short Chinese reason suitable for display, for example `图片未下载` when WeChat has not downloaded the original. Limited grants accept only messages inside their chats and date range. The tool takes no file path, so it cannot read anything other than a picture of a message the client can already read.
