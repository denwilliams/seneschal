# Node runtime security and rollout

The Docker images and Actions jobs pin the exact Node 24 LTS release in
[`.node-version`](../../.node-version). For direct installs, use that release or
an up-to-date, security-patched 24.x release. `22.19.0` is the harness's SQLite
compatibility floor, not security guidance. The Node runtime and its bundled
components are separate from the npm lockfile and `npm audit`.

## Issue #70: 24.23.0 → 24.24.0

The [December 2026 security advisory](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases)
and [24.24.0 release notes](https://nodejs.org/en/blog/release/v24.24.0) identify
four high-severity fixes for Node 24.x tracked by #70: CVE-2026-143941 (HTTP/2),
CVE-2026-143942 and CVE-2026-143943 (TLS), and CVE-2026-143948 (crypto).
The previous pin, 24.23.0, predates these fixes.

Selected `process.versions` values from the official Linux arm64 Node binaries:

| Runtime | Brotli | SQLite | OpenSSL | nghttp2 | Undici (bundled) |
| --- | --- | --- | --- | --- | --- |
| 24.23.0 | 1.2.1 | 3.54.1 | 3.5.9 | 1.71.0 | 7.30.2 |
| 24.24.0 | 1.2.1 | 3.54.1 | 3.5.10 | 1.71.0 | 7.30.4 |

The official `node:24.24.0-bookworm-slim` image index includes `linux/amd64`
and `linux/arm64/v8`. The harness gets Node from its final base image; the
sandbox copies the Node binary from its Wrangler build stage. The bundled CLI
Docker smoke checks the exact `.node-version` pin in each final image.

## Issue #58: 24.22.0 → 24.23.0

The [Node 24 changelog](https://github.com/nodejs/node/blob/v24.23.0/doc/changelogs/CHANGELOG_V24.md)
records the two security releases included in 24.23.0 (Krypton LTS). On 24.22.0,
these fixes were absent; 24.23.0 includes all of them:

| First patched Node 24 release | Issue #58 advisories |
| --- | --- |
| 24.22.1 | [CVE-2026-111497](https://github.com/advisories/GHSA-9v8h-qqgm-4m35) (critical Brotli fix backported before the component bump); CVE-2026-105482, CVE-2026-105483, CVE-2026-106069 (high) |
| 24.22.3 | CVE-2026-123863, CVE-2026-123864, CVE-2026-123865, CVE-2026-123866, CVE-2026-123872, CVE-2026-123874, CVE-2026-126051 (high); updates Brotli to 1.2.1 |

Selected `process.versions` values from the Linux arm64 Node binaries:

| Runtime | Brotli | SQLite | OpenSSL | nghttp2 | Undici (bundled) |
| --- | --- | --- | --- | --- | --- |
| 24.22.0 | 1.2.0 | 3.53.4 | 3.5.8 | 1.70.0 | 7.29.1 |
| 24.23.0 | 1.2.1 | 3.54.1 | 3.5.9 | 1.71.0 | 7.30.2 |

The official `node:24.23.0-bookworm-slim` tag lists `linux/amd64` and
`linux/arm64/v8`. The bundled CLI Docker smoke workflow builds both final images,
checks `node --version` against the exact pin, and checks Brotli and `node:sqlite`
in each final image as its unprivileged runtime user with networking disabled.

## Update running installations separately

Merging source changes does not update an installed Node binary, a built image,
or a running container. Schedule an operator-approved rollout:

- **Direct install:** upgrade the Node binary used by the launcher/service to the
  release in `.node-version` or a newer security-patched 24.x release. Verify with
  that executable's `node --version`, rebuild with `npm ci && npm run build`, and
  restart the service using the patched binary.
- **Compose harness:** rebuild and recreate the harness service with
  `docker compose up -d --build harness`, preserving your deployment's existing
  Compose overrides and data/config mounts. Run
  `docker compose exec -T harness node --version` and expect `v24.24.0` for this
  rollout (or the exact `.node-version` in a later checkout).
- **Thread sandboxes:** separately rebuild or pull the updated image for the
  configured tag (for example,
  `docker build -f Dockerfile.sandbox -t seneschal-sandbox:latest .`). Let active
  work finish and recreate affected thread containers; restarting an existing
  container does not change its image. Handle any needed work in the container's
  `/repos` layer before replacement. Run `node --version` in a newly created
  thread sandbox and expect `v24.24.0` (or the exact `.node-version` in a later
  checkout). Use the equivalent build/recreate procedure for other container
  backends or custom images based on these Dockerfiles.

CI picks up the new pin on new runs; it does not deploy any of the above. If a
rollout needs to be reversed, use the normal deployment rollback and verify the
resulting runtime. Rolling back to 24.23.0 restores exposure to the issue #70
advisories; schedule a new rollout with a patched runtime.
