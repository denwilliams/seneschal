# Pi Durable 1.7.0 upgrade

## Scope and upstream review

This is an internal runtime maintenance change, not a new user-facing capability.
The public feature inventory and website are unchanged.

Reviewed upstream [v1.5.0…v1.7.0](https://github.com/earendil-works/pi/compare/v1.5.0...v1.7.0)
(including Durable, Chord, AI and coding-agent changelogs, generation migrations,
SQLite storage/schema changes and package export maps).

- All five directly used packages (`pi-durable`, `chord`, `pi-ai`,
  `pi-agent-core`, `pi-coding-agent`, under `@earendil-works`) are pinned to
  **1.7.0**. Durable and the coding SDK pin their own Pi dependencies exactly;
  aligning the direct consumers avoids multiple incompatible runtime/type copies.
  Their schema, telemetry, codemode, MCP and TUI dependencies resolve to 1.7.0 too.
  The lockfile also includes upstream-required provider SDK/transitive changes;
  unrelated direct dependencies and the existing Undici override are unchanged.
- Chord's root no longer exports `NativeWatch`, `Context` or `JsonValue`.
  Use its supported `/watch`, `/context` and `/json` entry points. This is a real
  ESM startup failure, not just a TypeScript concern.
- Durable generation tasks move from v2 to **v3** (`afterTools` and `yield`
  phases), and tool tasks from v3 to **v4**. The host's fail-closed model recovery
  policy now recognizes generation v3 and its known phases, still rejects unknown
  versions/phases, and still checks pinned request/poll models and deferred handles.
- Durable adds signal waits, parking tools and hook tasks. Its 1.6.1 tagged parks,
  wraps, hook results and commit results, and transaction `submit` → `admit`
  rename require no host call-site adaptation: this harness does not use those
  old forms or implement custom storage. No approval or permission policy changes.
- SQLite's commit implementation changes to batched SQL. The schema remains
  **version 2** between 1.5.0 and 1.7.0; no harness schema migration is added.
  Older v1 fixtures still exercise the existing upstream v1 → v2 migration.

## Compatibility checks

`src/agent/durable/fixtures/pi-durable-1.5.0.sql` is a committed, synthetic
snapshot produced using the original locked 1.5.0 packages at harness base
`6ebfb6cdc30235bff63475c5ff31d5c4954d22b4`. It includes completed conversation
history, sibling forks, trunk context before/after the forks, channel state, a
queued request, an interrupted unsafe tool and an interrupted background job.
It contains no production state, credentials or real configuration. The generator
beside it refuses to run unless Pi Durable is 1.5.0; use a separate checkout of
that base with `npm ci`, copy the generator there, then run:

```sh
node --experimental-strip-types src/agent/durable/fixtures/generate-pi-durable-1.5.ts > fixture.sql
```

The upgrade test reopens this data with 1.7.0, checks identities/history/state,
settles pending and queued input without repeating the unsafe effect, and checks
that an interrupted job waits for an explicit decision. It then closes/reopens
again and verifies request deduplication. Existing crash, streaming, tool, abort,
wait-cancellation, job, subagent and factory tests cover current-version behavior.

Historical validation used Node 24.22.0 (the CI runtime at the time). To rerun,
use the current CI pin in `.node-version`:

```sh
npm ci
npm run typecheck
npm run build
node --experimental-strip-types --test --test-timeout=120000 --test-concurrency=2 'src/**/*.test.ts'
node scripts/smoke-durable.mjs
```

The smoke check links built session/Slack/factory startup modules against actual
package exports, opens only a fresh temporary SQLite store, and exercises faux
streaming, one synthetic tool, state and deduplication after reopen. No Slack
client, real model request, shell command, external tool or credential is used.
It does not start the live `dist/index.js` service.

## Backup, rollout and rollback constraints

No production deployment or live migration is performed by this change.

1. Before an authorized rollout, stop **all** harness writers cleanly. Preserve
   the previous code revision, lockfile, configuration and a consistent backup of
   each complete channel durable storage directory. A database copy made while
   WAL writers are active is not a safe backup: use a SQLite-aware backup or stop
   writers first, retaining the database and any required WAL files together.
   Also preserve workspace/output files needed to reconcile external effects.
2. Test an isolated copy with no live credentials or external-effect executors.
   Startup must stay paused until the existing recovery gate validates pending
   work, tool bindings, models and job definitions. Do not bypass that gate.
3. An interrupted unsafe tool is not replayed automatically. An interrupted job
   exec still needs its existing explicit retry/skip/abort decision. Check retained
   transcripts, state, pending requests and run records before resuming service.
4. **Do not downgrade a store written by 1.7.0 in place.** An unchanged SQL schema
   does not imply task/checkpoint compatibility: upstream explicitly warns that
   older runtimes cannot safely process the newer task versions and signal-only
   sleeps. This change does not establish downgrade compatibility.
5. To roll back, stop all new-version writers, preserve the post-upgrade store
   separately for investigation/reconciliation, and restore the complete
   pre-upgrade backup together with its matching code and lockfile. Reinstall via
   `npm ci`. Reconcile messages and external effects since the backup before
   resuming: restoring old data can lose new history or cause transport redelivery.
   If no consistent backup exists, prefer forward repair rather than guessing.

Registry checks at implementation time already showed Pi 1.8.0 available; 1.7.0
is intentional to match issue #20, not a claim to be latest. Other outdated direct
packages include MCP SDK, Playwright CLI, Slack Bolt, Node types, Croner, jose,
marked, pdfjs-dist, TypeBox, TypeScript and Undici. Keep these in separate work.
`npm ci` reports 7 audit findings (2 moderate, 2 high, 3 critical), down from 9
with the original lockfile; this is not a clean security audit or a broad fix.
