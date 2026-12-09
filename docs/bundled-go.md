# Bundled Go toolchain

`Dockerfile.harness` (host-mode bash / explicitly allowed `exec`) and
`Dockerfile.sandbox` (default Docker-mode bash) ship **Go 1.27.5** for Linux
**amd64 and arm64**. The complete official distribution lives in `/usr/local/go`;
`/usr/local/go/bin` is on the image's PATH, so `go` and `gofmt` work as the
non-root `node` / `sandbox` users without shell-profile setup. Image-owned
`/usr/local/bin/go` and `/usr/local/bin/gofmt` symlinks also survive Debian
login-shell PATH resets: Docker agent commands use `bash -lc` and then put
`/workspace/bin` first. The links preserve full-toolchain GOROOT discovery. The Node build
stage does not need Go. The purpose-specific `Dockerfile.home-assistant` remains
unchanged; custom channel images must supply their own development tooling.

## Version and integrity

Go 1.27.5 was the latest supported patch on the Go 1.27 line in the
[official download metadata](https://go.dev/dl/?mode=json) on **2026-12-09 UTC**.
Like the bundled service CLIs, the shared `scripts/install-go.sh` pins a version
and per-architecture SHA-256 digests, verifies before extraction, and rejects
unsupported architectures before download. It selects the **target image's**
`dpkg --print-architecture`, including under buildx emulation, not the host CPU.
Downloads use versioned HTTPS URLs, not `latest` or a vendor installer script.

| Archive | SHA-256 |
| --- | --- |
| `go1.27.5.linux-amd64.tar.gz` | `174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91` |
| `go1.27.5.linux-arm64.tar.gz` | `6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb` |

The full toolchain, standard-library sources, and license remain in runtime;
download archives and installer utilities stay in a disposable build stage.
Following [upstream installation guidance](https://go.dev/doc/install), the
installer refuses to overlay an existing Go tree. These are upstream integrity
pins, not independently verified signatures or a reproducible-build claim.

For [#57](https://github.com/denwilliams/seneschal/issues/57), on 2026-12-07 UTC we
checked the [official Go vulnerability database](https://vuln.go.dev/) OSV records
GO-2026-6848 through GO-2026-6858. All list the `toolchain` package with the
1.27 affected interval `[1.27.0-0, 1.27.4)`: Go 1.27.2 is in that interval and
Go 1.27.4 is outside it. The ten records other than GO-2026-6855 have no GOOS
or GOARCH restriction on their affected packages, so the range check applies to
both Linux amd64 and arm64. GO-2026-6855 is Darwin-only and does not apply to
either Linux image. This check covers the named advisories and their declared
platforms, not exploitability in a particular runtime or the rest of the image.

For [#63](https://github.com/denwilliams/seneschal/issues/63), the previous pin
was Go 1.27.4. The [Go 1.27.5 release notes](https://go.dev/doc/devel/release#go1.27.5)
and [upstream announcement](https://groups.google.com/g/golang-announce/c/m-SiZ8ZdQyI)
identify six additional standard-library fixes not shipped in 1.27.4 and
included in 1.27.5: CVE-2026-97044, CVE-2026-97047, CVE-2026-97048,
CVE-2026-97049, CVE-2026-97050, and CVE-2026-97053. On 2026-12-09 UTC neither
the Go vulnerability database nor public CVE.org, NVD, or GitHub Advisory
Database lookups returned matching records. This comparison uses the upstream
release, not a severity score or a finding that affected APIs are reachable in
a particular harness installation.

To upgrade, change the version and **both** digests in `install-go.sh`, verify
against upstream metadata and downloaded archives, update this document and
version assertions in `smoke-go.sh` / `src/agent/go-toolchain.test.ts`, then run
`npm test`, `npm run typecheck`, `npm run build` and all four Docker smoke jobs.
Do not add arbitrary version/checksum build-argument overrides.

## Runtime behavior and limits

Images default to `GOTOOLCHAIN=local`: ordinary builds/tests use the installed
compiler without silently fetching another toolchain. A project requiring a
newer Go version fails clearly; upgrade the image or explicitly opt in to
`GOTOOLCHAIN=auto` through the existing runtime environment mechanism. Projects
may still download their **module dependencies** when network access is allowed;
those are distinct from toolchain downloads. No module or build cache is seeded
in the image.

Pure-Go builds/tests work out of the box. A C compiler, headers, and native
libraries are **not** added: projects using cgo need a suitable custom image.
Go's build/module caches and default `$HOME/go/bin` are writable user-owned
paths, not part of the installed toolchain. If using `go install`, prepend
`$(go env GOPATH)/bin` to your shell PATH to run installed third-party commands.
For read-only-root sandboxes or overridden users/HOME, configure a writable
HOME/cache (for example inside that channel's private workspace). Container-local
caches disappear on container replacement unless deliberately kept in workspace.
Installing Go does not enable bash/exec, expand command allowlists, inject secrets,
or change workspace/repository isolation.

## Verification

On a Docker host, build both images and run a non-root smoke without network:

```sh
docker build -f Dockerfile.harness -t harness-go-smoke .
docker run --rm -i --network none --user node --entrypoint /bin/sh \
  harness-go-smoke -s < scripts/smoke-go.sh

docker build -f Dockerfile.sandbox -t sandbox-go-smoke .
docker run --rm -i --network none --user sandbox --entrypoint /bin/sh \
  sandbox-go-smoke -s < scripts/smoke-go.sh

# Cover the actual reused + throwaway Docker agent bash -lc command builders:
npm ci && npm run build
node dist/cli/smoke-go-image.js harness-go-smoke node
node dist/cli/smoke-go-image.js sandbox-go-smoke sandbox
```

`smoke-go.sh` first checks that the image defaults to `GOTOOLCHAIN=local`
before explicitly configuring its hermetic helper. It verifies the exact
version and native architecture, formats a tiny
standard-library program, runs its test, builds it, and executes the binary.
It uses a disposable HOME with fresh caches, clears inherited environment/config,
sets `GOTOOLCHAIN=local`, `GOPROXY=off`, `GOSUMDB=off`, and tests pure Go with
`CGO_ENABLED=0`. No forced GOROOT masks errors in runtime copying/discovery.
The existing `.github/workflows/bundled-clis.yml` runs both service CLI and Go
smokes for both images on native amd64 runners on pull requests and on native
amd64 and arm64 runners on `main`. Each job
also calls `smoke-go-image`: it uses the actual `buildCreateArgs`/`buildExecArgs`
and `buildRunArgs` implementations to execute both reused and throwaway
non-root, network-none login-shell paths. It checks the untouched image
`GOTOOLCHAIN` default and workspace-bin precedence, then performs the complete
fresh-cache Go smoke without a PATH/GOROOT repair. Temporary containers and
workspace files are cleaned up. It does not
publish images or deploy anything.

Offline Node regressions exercise the real shell installer with download fixtures
for both architectures, failures and cleanup, checksum rejection, existing-tree
protection, Docker/CI wiring, and smoke environment/commands. These do not replace
real Docker smoke tests.

Without Docker, a native binary-only check is possible as non-root:

```sh
sh scripts/install-go.sh "$(dpkg --print-architecture)" /tmp/go-check
PATH=/tmp/go-check/bin:$PATH GOTOOLCHAIN=local sh scripts/smoke-go.sh
```

That verifies downloads/native execution, not final image wiring.

## Rollout (operator only)

After review and merge, rebuild and smoke both images from the approved commit
on the deployment architecture(s) using the checks above. Record the prior
image IDs/digests before retagging. Restarting a container or retagging an
image does not update an existing container's filesystem.

### Harness (host-mode commands and allowed exec)

Use the existing deployment's Compose files and overrides for every command.
Rebuild, then recreate the service when rollout is approved. Keep the existing
mounts and configuration:

```sh
docker compose build harness
docker compose up -d --no-deps --force-recreate harness
docker compose exec --user node harness bash -lc \
  'command -v go && command -v gofmt && go version && go env GOTOOLCHAIN'
```

Expect `go version go1.27.5 linux/amd64` or `go version go1.27.5 linux/arm64`
and `local` with the default environment.

### Docker-mode sandboxes

On the Docker host used by the harness, rebuild the default sandbox image (or
tag it with the configured `sandbox.image` reference if different):

```sh
docker build -f Dockerfile.sandbox -t seneschal-sandbox:latest .
```

When rollout is approved, drain active work, push or save anything needed
from container-local `/repos`, then remove the affected reused sandbox
containers. The next channel command creates one from the rebuilt image;
throwaway sandboxes use the rebuilt image on their next run. In a fresh
Docker-mode channel command, check the same version and default as above:

```sh
command -v go && command -v gofmt && go version && go env GOTOOLCHAIN
```

Check the selected paths too: a workspace tool can shadow the image's Go.

If rollback is needed, restore the previous image reference(s) and recreate
the affected service and/or sandbox containers again. The prior images still
lack the Go 1.27.5 fixes.
