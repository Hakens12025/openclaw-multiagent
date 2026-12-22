# Runtime Core

> Block ID: `runtime-core` | Type: `core`

## Responsibility

Own runtime truth objects and persistence primitives.

## Owned Truth

- contract
- message envelope
- runtime result
- ledger
- lock/store

## Interfaces

- contract store API
- runtime result protocol
- control-plane store paths

## Normal Files

The canonical file ownership rules live in `extensions/watchdog/lib/dev/system-block-registry.js`. Use this page for agent handoff and use the registry for automated checks.

## Boundaries

- Keep changes inside this block unless the task is deliberately split.
- Cross-block runtime edits require an explicit split or interface-level change.

## Filesystem Primitives

One implementation each, because Windows differs from POSIX in all of them (`lib/state/state-file-utils.js`, re-exported by `lib/state.js`):

- `linkDirectory` creates every directory link (a junction on Windows, where symlinks need a privilege).
- `isInsidePath` is the only containment check (Windows paths are case-insensitive).
- `atomicWriteFile` replaces files (Windows refuses the rename while another handle is open, so it retries there).
- `toSlashPath` gives the `/` form of a path that is stored, shown to agents, or matched against a pattern.

## Minimal Tests

- `extensions/watchdog/tests/contract-store.test.js`
- `extensions/watchdog/tests/runtime-result-protocol.test.js`

## Agent Assignment

Assign this block when the task changes what the system considers true.

Before implementation, run:

```bash
node scripts/openclaw-block-check.js --primary runtime-core
```

