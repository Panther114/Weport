# Stage 1 Go/No-Go Spike Results

Date: 2026-12-13. Machine: Windows 11 x64, WeChat 4.x running and logged in.
Library: `better-sqlite3-multiple-ciphers` 13.2.0 (SQLite 3.54.1, SQLite3 Multiple Ciphers 2.7.1).
The package ships N-API prebuilds for win32, darwin and linux on x64 and arm64, so it loads
unchanged in plain Node and in Electron 43; no Electron rebuild step is required.

Cipher settings used for every database: `cipher='sqlcipher'`, `legacy=4`, and either
`hexkey='<64 hex>'` (account passphrase given as decoded hex bytes) or
`key="x'<64 hex page key><32 hex salt>'"` (per-database raw key).

| Check | Result |
| --- | --- |
| Account passphrase opens private copies of every database | PASS: 22 of 22 databases, 526 tables |
| Committed WAL frames are visible | PASS: all 22 copies carried a WAL; newest message 0.6 h old |
| Message shards readable | PASS: 269 chat tables, about 161,000 rows |
| Per-database raw key (PBKDF2-SHA512, 256,000 iterations, page-1 salt) opens `session.db` | PASS |
| Read-only open of every live database while WeChat runs | PASS: 22 of 22, 3.7 s, no lock errors |
| Write (table + trigger) on a copy, reopen, `integrity_check` | PASS |
| Legacy WCDB engine reads the copy identically after the write and after its removal | PASS: same session list and message count |

Scripts: `scripts/engine/spike-write-compat.mjs` (step 6, through
`scripts/engine/real-profile-bridge.cjs` and `scripts/engine/legacy-oracle.mjs`). The
copy-and-open checks of steps 1–5 were run from a throwaway script with the same settings.
Private copies were deleted after each run; no key or message content was printed.

Decision: GO. The engine is built on SQLite3 Multiple Ciphers; no custom SQLCipher build or
decrypting VFS is needed.
