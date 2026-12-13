# Table Snapshots

Backups (`electron/services/backupService.ts`) store each WeChat table as a snapshot file (`*.wfsnap`), and restores load those files back. Implementation: `electron/engine/domains/snapshots.ts` and `electron/engine/write/snapshotFormat.ts`. Evidence: `npm run engine:snapshot-compat` checks two things against the legacy engine. Exports must match it byte for byte, and each engine must restore the other's files.

## File Format

- Line 1 is `WEFLOW_SNAPSHOT_V1`. The 1.x spelling is kept so that backups move freely between Weport 1.x and v2.
- Line 2 is a JSON array of the table's column names, in table order.
- Each further line holds one row of tab-separated cells in rowid order. The file ends with a newline.

| Cell | Value |
|---|---|
| `n` | NULL |
| `i:<decimal>` | INTEGER (signed 64-bit) |
| `f:<number>` | REAL; `inf`, `-inf`, `nan` for non-finite values |
| `t:<base64>` | TEXT, its exact bytes |
| `b:<base64>` | BLOB |

## Export

- Request: `exportTableSnapshot(kind, dbPath, tableName, outputPath)` returns `{ success, rows, columns }`.
- `kind` must be one of `session`, `contact`, `emoticon`, `message`, `media`, `sns`, `hardlink`. Any other kind, or a database that does not exist, gives `db_not_found`. A missing table gives `table_not_found`.
- The output directory is created when missing. The file is written as `<output>.partial` and renamed when complete, so an interrupted export never leaves a truncated snapshot under the final name. If the output file cannot be opened the result is `open_output_failed`.
- Rows are streamed with a 1 MiB write buffer, so tables of any size export in constant memory.
- TEXT cells hold the stored bytes unchanged, including bytes that are not valid UTF-8.

## Import

- Requests:
  - `importTableSnapshot(kind, dbPath, tableName, inputPath)`;
  - `importTableSnapshotWithSchema(…, createTableSql)`.

  Both return `{ success, rows, inserted, ignored, malformed, columns }`.
- **Schema statement.** `createTableSql` must be exactly one `CREATE TABLE` statement. An empty statement, another statement kind, or more than one statement gives `missing_or_invalid_schema`. A statement that does not compile or run gives `create_table_failed`. A table that already exists is kept.
- **Missing database.** When the target database does not exist, the schema variant creates it, encrypted with the account key, as 1.x did. This applies only inside the account directory and only for passphrase accounts.
- **Input errors:**
  - a missing input file gives `open_input_failed`;
  - a wrong first line or an unreadable column list gives `invalid_snapshot`;
  - a missing table gives `table_not_found`;
  - no file column that exists in the table gives `no_matching_columns`.

  File columns that the table lacks are ignored, and `columns` counts the matched columns.
- **Row handling:**
  - Rows are inserted with `INSERT OR IGNORE`. `ignored` counts readable rows that matched an existing key.
  - Empty lines are skipped, and a trailing `\r` is removed.
  - A row with fewer cells than the header is counted in `malformed`. Extra cells are ignored.
  - Unknown cell tags and invalid base64 text read as NULL, as in 1.x.

## Differences from the Legacy Engine

- **REAL precision.** REAL values are written with full precision; 1.x printed six significant digits (`0.333333`, `1.23457e+08`), which lost data. Both engines read either form.
- **Atomic import.** An import runs in one transaction. 1.x committed rows one by one and stopped at the first unreadable number, which left a partial table and reported `exception`.
- **Unreadable rows.** An unreadable integer or real makes v2 count that row as malformed and continue.
- **Audit.** Imports run inside the read-only guard's audit trail; 1.x wrote outside it.
