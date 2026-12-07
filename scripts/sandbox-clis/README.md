# Sandbox CLI dependency graph

`Dockerfile.sandbox` installs this manifest/lock with `npm ci --omit=dev
--ignore-scripts`, then explicitly compiles only `better-sqlite3` against the
pinned image Node runtime. Keep optional platform packages enabled.

## Temporary ZIP mitigation (issue #45)

Both camoufox-cli 0.7.6 (our pin) and latest 0.8.0 still pin camoufox-js
0.11.2, which requests adm-zip ^0.5.16. That range cannot select the combined
high-advisory fix 0.6.1. Override **only camoufox-js -> adm-zip** to 0.6.1;
do not replace the browser owner, fingerprint generator, SQLite ABI, or CLI.
The upstream camoufox-js 0.14.0 uses adm-zip ^0.6.0, but replacing the CLI's
pinned camoufox-js with that release is a broader unvalidated API change.

Removal condition: a supported camoufox-cli release pins a compatible
camoufox-js whose own range resolves adm-zip >=0.6.1 and passes these tests
and the offline native/browser smoke. Upgrade the owner and remove the
override together; do not remove it just because 0.6.0 is allowed upstream.

`npm test` exercises the real Camoufox browser/addon download and extraction
APIs with local HTTP/ZIP fixtures, permissions, bounded sync/async inflation,
and malformed input. It does not download a browser or need native bindings.
The image CI additionally runs `scripts/smoke-camoufox.mjs` as an unprivileged
user without network access against the rebuilt native binding and browser.
This graph remains subject to full npm audit, including development packages;
version-floor regressions are not a replacement for fresh advisory scanning.
