# Differential Testing of the Engine

## Purpose

The v2 engine replaces the legacy WCDB stack behind an unchanged IPC surface. The differential harness records what the legacy build returns for a fixed matrix of renderer-facing calls and compares every later build against that record.

## Components

| File | Role |
|---|---|
| `electron/engine/testing/fixture/` | Generates a synthetic, SQLCipher 4 encrypted WeChat 4.x account from the schema census (`docs/engine/wechat-schema.json`). |
| `scripts/engine/fixture-fidelity.mjs` | Confirms that the legacy engine reads the synthetic account correctly (`npm run engine:fixture-fidelity`). |
| `scripts/engine/ipc-matrix.mjs` | The read-only call matrix (sessions, message pages, search, groups, analytics, Moments) and the export formats. |
| `scripts/engine/ipc-record.mjs` | Launches a build hidden against a private profile, records the registered IPC handlers against the preload channels (channel parity), runs the matrix and all ten export formats, and writes a normalised record. |
| `scripts/engine/ipc-normalise.mjs` | Removes run-specific values: recording-time timestamps, export task identifiers, timings, scratch paths and concurrent write order. |
| `scripts/engine/ipc-diff.mjs` | Compares two records; differences not listed in `docs/engine/differences.json` fail the run. |
| `electron/engine/testing/golden/ipc-fixture.json` | Golden record produced by the `pre-mit-baseline` build. |

## Usage

```sh
npx vite build          # the recorder launches dist-electron/main.js of the given app directory
npm run engine:diff     # records the current tree and compares it with the golden
```

The golden is regenerated only from the legacy oracle build (`.cache/oracle-src`, a detached worktree of tag `pre-mit-baseline`):

```sh
node scripts/engine/ipc-record.mjs --app .cache/oracle-src --out electron/engine/testing/golden/ipc-fixture.json
```

The same comparison through the v2 engine, or with v2 running in shadow next to the legacy host:

```sh
WEPORT_ENGINE=v2 npm run engine:diff
WEPORT_ENGINE=shadow node scripts/engine/ipc-record.mjs --app . --out .cache/ipc-records/shadow.json   # prints [engine-shadow] summaries
node scripts/engine/host-replay.mjs electron/engine/testing/golden/host-trace.json --process          # through the built engine process
```

A packaged build is recorded with `--exe release/win-unpacked/Weport.exe` instead of `--app`. On 2026-12-14 the packaged build in v2 mode matched the golden in all 70 calls and 10 export formats. The channel list differed only by `IMPORT_SHARED_TEXTURE_RELEASE_RENDERER_TO_MAIN`, an internal channel that the development Electron runtime registers and the pruned package does not.

## Live Acceptance

Two scripts run against the user's own WeChat installation through `real-profile-bridge.cjs`, which reads the stored account settings. Neither sends messages, marks chats read, or edits or deletes messages.

| Command | Checks |
|---|---|
| `npm run engine:live-writes` | Anti-recall and Moments trigger checks agree between the engines on every chat. After a snapshot, protection is installed on the least recently active unprotected chat, seen by both engines, removed, and the schema compared with its earlier state. |
| `npm run engine:live-monitor -- <minutes>` | The legacy and v2 monitors run side by side; reported files, coverage in both directions and the v2 delay are summarised. |

Results on 2026-12-14 (Windows, WeChat 4.x running):

- `engine:live-writes`: 213 chats, 193 already protected, 0 disagreements. Install, repeated install (`alreadyInstalled`), and uninstall passed on a chat idle for 182 days. The only schema change left is the index `weport_anti_recall_cache_age` on the kept cache table. The Moments trigger was already installed by the user and was left unchanged. WeChat kept running.

## Determinism

Two consecutive legacy recordings compare with zero differences. The recorder pins the time zone to `UTC`, the only zone that the legacy DLL's C runtime and Node interpret alike (the runtime reads an IANA name such as `Asia/Shanghai` as UTC without an error), uses a fixed scratch location so that message keys (which embed absolute database paths) are stable, and refuses to write a record that still contains the home directory or user name of the recording machine.

## Intentional Differences

A behaviour change of the v2 engine (for example a bug fix) is recorded in `docs/engine/differences.json` with a path pattern and a reason. Unlisted differences fail `npm run engine:diff`.
