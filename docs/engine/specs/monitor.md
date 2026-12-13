# Database Change Monitor

## Scope

This specification defines `setMonitor` and its `monitor` events, served by
`MonitorDomain` (`electron/engine/domains/monitor.ts`) and `ChangeWatcher`
(`electron/engine/watch/changeWatcher.ts`). Listeners in the service layer
(`chatService.addDbMonitorListener`, message push and anti-recall) use these
events to refresh sessions and to detect new messages.

## Legacy Behaviour

The legacy DLL started a `ReadDirectoryChangesW` watch on the account
directory, filtered for `.db-wal` files, and wrote one JSON line per change to
a named pipe (`\\.\pipe\weflow_monitor_…`) with the fields `action`, `db` and
`table` (from the DLL's string table). The host forwarded each line as
`{ id: -1, type: 'monitor', payload: { type: action || 'update', json: line } }`.
The notification named a file, not a row or a table.

## Inputs

`setMonitor()` takes no arguments. It requires an open account and returns
`{ success: true }` when at least one storage folder is watched, else
`{ success: false }`. A second call restarts the watch. The watch ends when the
account closes.

## Events

Each settled change produces the event
`monitor` with payload `{ type: 'update', json }`, where `json` is the text of:

| Field | Value |
|---|---|
| `action` | `'update'` |
| `db` | file name of the changed database, for example `message_0.db` |
| `table` | `'session'`, `'contact'` or `'sns'` for those folders; `'message'` for a message shard; the file name without `.db` for other files in `message/` (for example `media_0`) |
| `tables` | message shards only: the `Msg_<md5>` tables whose newest `sort_seq` advanced since the shard was last examined, in name order; may be empty |

`tables` is an addition: listeners that look for message table names in the
payload (message push) refresh only those chats, and an empty list or an absent
field still leads them to a full rescan, as with the legacy notification. Edits
and deletions do not advance `sort_seq`, so they produce an empty `tables`.

## Detection

- One non-recursive `fs.watch` per folder `session`, `message`, `contact` and
  `sns` under `db_storage`; only names ending in `.db-wal` are considered.
- A file is reported once its WAL has been quiet for 250 ms, so one transaction
  that writes many pages produces one event.
- The newest `sort_seq` of every message table is read when the monitor starts
  and again for a shard each time it changes; each read is one descent of the
  table's `sort_seq` index.

## Edge Cases

- Folders that do not exist or cannot be watched are skipped.
- A table created after the monitor started is reported when its shard next
  changes.
- Events are dropped when no event sink is installed (the host installs one).
