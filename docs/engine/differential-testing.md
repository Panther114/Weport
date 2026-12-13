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

## Determinism

Two consecutive legacy recordings compare with zero differences. The recorder pins the time zone to `UTC`, the only zone that the legacy DLL's C runtime and Node interpret alike (the runtime reads an IANA name such as `Asia/Shanghai` as UTC without an error), uses a fixed scratch location so that message keys (which embed absolute database paths) are stable, and refuses to write a record that still contains the home directory or user name of the recording machine.

## Intentional Differences

A behaviour change of the v2 engine (for example a bug fix) is recorded in `docs/engine/differences.json` with a path pattern and a reason. Unlisted differences fail `npm run engine:diff`.
