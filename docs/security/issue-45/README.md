# Dependency remediation #45 — 2026-12-07

## Scope, baseline and scanner

Baseline: fresh `main` **df3cfe51589efc07f949faa9770b62eb73bfaf21**.
Node **24.22.0**, npm **12.2.3**, public npm registry. npm was absent from
sandbox PATH: downloaded the registry npm distribution and verified its
SHA-512 against registry metadata before use; no system install or live
runtime changes. JSON evidence is in [before](audit-before.json) and
[after](audit-after.json); these are scanner results, not advisory suppressions.

Inventory: `git ls-files` checked npm manifests/locks and other ecosystem
names (Swift, Cargo, Go, Python, Ruby, Composer, Maven/Gradle, .NET, Elixir).
The four baseline npm projects were root, `scripts/wrangler`, `web/console2`,
and `website`. `apps/apple/Packages/SeneschalCore/Package.swift` declares no
external packages; no other third-party lockfile was found. Inspected
Dockerfile installs too: sandbox AgentMail/Camoufox were inline, untracked
npm resolutions. This PR makes that fifth graph tracked and reproducible.

In **each** project (including development, peer and optional dependencies):

```sh
npm audit --package-lock-only --include=dev --include=optional --include=peer --ignore-scripts --json --registry=https://registry.npmjs.org
```

For the baseline inline graph, a disposable empty directory held a private
manifest with exact dependencies `agentmail-cli: 1.10.0` and `camoufox-cli:
0.7.6`. Ran `npm install --package-lock-only --ignore-scripts --no-audit
--no-fund --registry=https://registry.npmjs.org`, then the same audit command.
This represents a build resolving on the audit date, not an installed image.

| Graph | Before critical/high/moderate/low | Candidate critical/high/moderate/low |
| --- | --- | --- |
| Root | 3 / 2 / 2 / 0 | 0 / 0 / 2 / 2 |
| Wrangler | 0 / 3 / 0 / 0 | 0 / 0 / 0 / 0 |
| Sandbox inline → `scripts/sandbox-clis` | 0 / 3 / 2 / 0 | 0 / 0 / 2 / 0 |
| Console | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| Website | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |

Counts are **package entries**, including propagated owner/metavulnerability
entries; not unique advisories. Combined baseline: **ten unique high/critical
advisories, eleven advisory/graph occurrences**. Candidate: **zero high or
critical** in all five graphs. Moderate/low entries remain: root Hono,
@hono/node-server, minimatch and propagated Pi owner; sandbox glob/minimatch.
They were not suppressed or swept into unrelated upgrades. A nonzero audit
exit for these lower findings is not described as a completely clean audit.

## High/critical paths and fixes

| Baseline path | Advisories (GHSA) | Before → candidate |
| --- | --- | --- |
| Root pi-coding-agent → cross-spawn; pi-coding-agent → pi-mcp → cross-spawn; MCP SDK shares deduplicated copy | [ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) (critical), [m6qr-m48x-3xhh](https://github.com/advisories/GHSA-m6qr-m48x-3xhh), [w3gc-668g-rf8f](https://github.com/advisories/GHSA-w3gc-668g-rf8f) | 7.0.6 → 7.1.2; combined floor 7.1.1 |
| Root pi-coding-agent → minimatch | [cf2h-pxjq-68xw](https://github.com/advisories/GHSA-cf2h-pxjq-68xw) | 11.0.3 → 11.0.9; high floor 11.0.7 |
| Root pi-ai → @google/genai → ws | [37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) | 8.21.0 → 8.23.1; floor 8.23.0 |
| Wrangler → miniflare → ws (separate graph) | [37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) | 8.21.0 → 8.23.1 |
| Sandbox camoufox-cli → camoufox-js → adm-zip | [xcpc-8h2w-3j85](https://github.com/advisories/GHSA-xcpc-8h2w-3j85), [7q85-xj36-vmfc](https://github.com/advisories/GHSA-7q85-xj36-vmfc), [rcw4-f5rp-g42v](https://github.com/advisories/GHSA-rcw4-f5rp-g42v), [j5f4-cc29-5x44](https://github.com/advisories/GHSA-j5f4-cc29-5x44), [8238-w5pm-2374](https://github.com/advisories/GHSA-8238-w5pm-2374) | 0.5.18 → 0.6.1; combined floor 0.6.1 |

Regeneration (no forced fixes or manually edited lockfile versions):

- Update all five direct Pi-family pins from 1.7.0 to 1.8.0 to preserve SDK
  compatibility; `npm install --package-lock-only --ignore-scripts --no-audit
  --no-fund`, then `npm update ws --package-lock-only --ignore-scripts
  --no-audit --no-fund`. Google GenAI's existing ^8.21.0 range accepts the fix.
- Wrangler 4.151.1 → 4.171.0 via the same install command in
  `scripts/wrangler`. Its new Miniflare owner pins ws 8.23.1 and Undici
  7.30.2 directly; remove the now-obsolete Miniflare Undici 7.30.1 override
  rather than downgrading that supported fix. Both Docker stages now use ci.
- Add the sandbox CLI manifest/lock; keep CLI owners at their existing pins,
  and narrowly override **camoufox-js → adm-zip = 0.6.1**. Latest camoufox-cli
  0.8.0 still pins camoufox-js 0.11.2, whose ^0.5.16 ZIP range excludes the
  fix. Upstream camoufox-js 0.14.0 allows ^0.6.0, but replacing the CLI's
  pinned owner is a broader unvalidated change. See its [removal condition
  and compatibility rationale](../../../scripts/sandbox-clis/README.md).

`npm ls ... --all` succeeded in all affected installed graphs: root (Pi
family, cross-spawn, minimatch, ws); Wrangler (wrangler, miniflare, ws,
undici); sandbox (camoufox-cli, camoufox-js, adm-zip, better-sqlite3).
Every affected lockfile copy is also checked by regression tests, not only
the hoisted installed copy. Repeated full audits **without**
`--package-lock-only` after clean installs returned the same counts.

## Compatibility and validation

Clean installs succeeded for all five projects: root, console and website
`npm ci --no-audit --no-fund`; Wrangler and sandbox CLI
`npm ci --omit=dev --ignore-scripts --no-audit --no-fund`. The `--no-audit`
install flag avoids duplicate implicit scans; full explicit scans above
include development dependencies and are not disabled or filtered.

- `npm run typecheck`: passed.
- `node --experimental-strip-types --test --test-timeout=120000 --test-concurrency=2 'src/**/*.test.ts'`: **3,070 passed, 44 skipped, zero failures** (3,114 tests total).
- `node --experimental-strip-types --test src/util/dependency-security.test.ts src/agent/wrangler-image.test.ts src/agent/bundled-clis.test.ts`: 29 passed.
- `npm test --prefix scripts/sandbox-clis`: 8 passed. Real browser/addon
  download/extraction consumer APIs against local fixtures; executable
  permissions/SUID stripping; bounded sync/async inflation (including zero
  declared size); huge declared-size handling; async malformed-input errors.
- `node --experimental-strip-types --test src/agent/durable/upgrade.test.ts`:
  4 passed: migration, recovery without replay, receipt deduplication,
  reopen, and atomic migration refusal for NUL/lone-surrogate index values.
- `npm run typecheck --prefix web/console2`, `npm test --prefix web/console2`:
  passed (104 unit tests). `npm run build`: passed (TypeScript plus console
  production bundle); only existing Vite script/chunk warnings.
- `npm test --prefix website`, `npm run build --prefix website`: passed
  (8 tests). Website content unchanged: internal dependency/security work,
  no user-facing feature or visual change.
- Updated Wrangler 4.171.0: `deploy --dry-run --outdir ...` on a trivial
  local Worker succeeded with empty inherited environment, no credentials,
  telemetry disabled; no upload. Version/help and image pin checks pass.
- Supported minimum **Node 22.19.0 arm64** (official distribution SHA-256
  verified): root TypeScript check, 13 security/migration/runtime checks,
  and all 8 sandbox ZIP checks passed. Full suite runs on pinned image/CI
  Node 24.22.0 arm64 here. An initial x64 Node download could not execute on
  this arm64 sandbox; reran successfully with the correct architecture.
  Checked every declared engine range: all root/console/site/sandbox ranges
  accept 22.19.0. Wrangler's optional **Windows ia32** sharp binary is
  Node-20-only, excluded on our supported Linux amd64/arm64 image targets.

Local coverage limits: no Docker daemon/CLI, compiler, root apt access,
Swift toolchain or container/SBOM scanner. **The rebuilt native SQLite
binding, real image build and browser payload smoke were not run locally.**
The existing bundled-image CI now watches the new lockfile and runs a new
non-root, `--network none`, `env -i` Camoufox/SQLite/PNG smoke against the
actual sandbox image (amd64 on PR; also arm64 after merge). Review must
inspect those CI results; adding a check is not evidence it passed. Console
browser/e2e tests were not run locally (no console dependency/UI change).
OS packages, downloaded Go/service CLIs, browser payload vulnerabilities,
Swift/OS SDK security and installed/deployed images remain **unknown**, not
cleared by npm audit. No secrets or live service were inspected.

## Migration, rollout and rollback

**Pi Durable 1.8 adds SQLite schema 3**: indexed task/document kinds,
document keys and submission request IDs change from JSON string literals
to plain text. The SDK migrates atomically on open. Stored escaped NUL or
lone-surrogate values refuse migration instead of corrupting data; regression
tests prove refusal retains schema 2 and original request IDs. No manual
state repair or live database migration was performed here.

Before an approved rollout: take a consistent, restorable channel database
backup and validate migration on an isolated copy without production
credentials/external effects. If refusal occurs, retain the old release and
backup, and request a human data-remediation decision; do not rewrite or
silently drop indexed values. Preserve normal review/merge/deploy gates.
Rebuild **both** images to consume the locks (including compiling
better-sqlite3 against the pinned Node); validate image smoke on deployment
architectures. An authorized restart/recreation of harness and sandbox
containers is required before installed workloads use patched dependencies.

Rollback is not merely a dependency downgrade after schema 3 has opened a
store: coordinate old code/image restoration **with a compatible consistent
pre-upgrade data backup**. Preserve post-upgrade writes for recovery and
obtain a human decision before restoring older state; never run old SDK
queries directly against schema 3. No deployment or rollback is authorized
or executed by this PR.

GitHub command: `gh api --paginate --slurp
'repos/denwilliams/seneschal/dependabot/alerts?state=open&per_page=100'`.
Baseline completed **one final page (15 entries < 100)**: six high/critical
alerts #10, #11, #13, #14, #15, #16 (five advisory IDs). These track default
branch locks, not this candidate. After approved merge and GitHub rescan,
re-run with pagination and confirm those alert IDs close and no new
high/critical alerts appear (including the new sandbox CLI lock). A clean
candidate high/critical audit, delayed alert closure, and a rebuilt/restarted
installed release are three distinct facts. The last two are follow-up
verification, not claimed here. Daily monitoring is managed separately.
