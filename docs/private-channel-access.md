# Private-channel access for companion and shared console APIs

The Mac/iPhone app, web console, status endpoint, artifact downloads and factory MCP adapter share a server-enforced Slack channel boundary. Sidebar filtering alone is not authorization. This is not a hostile multi-tenant execution sandbox: explicit cross-channel sharing, operator configuration, external publications and agent tools still have their own trust boundaries.

## Policy and identity

- Keep existing deployment access restrictions (Access, authenticated proxy or private network). This change does not turn a listener into an anonymously public API. With server-side Access validation enabled, every console/status/download request must present a valid JWT. Identity headers such as `Cf-Access-Authenticated-User-Email`, forwarded headers, request bodies and claimed Slack IDs do not establish identity.
- Verify channel privacy using the bot installation's authenticated `auth.test` workspace and `conversations.info`. Configured/remembered channel IDs and names are not privacy evidence. Unknown privacy, API failures, missing verifier and DMs (including group DMs) are denied. Name-only configuration is hidden until the harness has seen its Slack ID.
- Verified public channels remain readable under the existing deployment gate, including for an unmapped Access account. Private channels additionally require the verified Access email to map to a Slack user through `webConsole.companion.users`, that user's active account to belong to the bot's workspace (`users.info`), and that human to appear in `conversations.members` (all cursor pages are checked). Bot membership is not human authorization. Cross-workspace human identities are denied conservatively, including external Slack Connect users.
- The mapping is usable for reads even with `companion.enabled: false`. Native session handoff requires a verified Access identity, not send permission or a Slack mapping: read-only members and unmapped public-only viewers can sign in. Enabling sending remains a separate permission. Existing `allowUsers`, action opt-in/CSRF/body/rate limits, approver checks, approval snapshots and merge/stale-action protections remain in force.
- Channel listings, tree/activity entries, task counts and references are filtered before reading private stores. Direct channel/thread/workflow/context/memory/state/list/tool/workspace/database routes, mutations, sends and downloads use the same request-scoped source. An inaccessible or unknown channel returns `404 {"error":"Not found"}` on console APIs, without naming it. The artifact listener returns its generic 404; OAuth returns its generic authorization-unavailable error. Lack of a configured Access session still returns 401 before routing.
- MCP has a separately configured transport bearer token but no per-human identity contract. It therefore exposes verified **public factories only**, even if an Access assertion is supplied. A bearer token never grants private access. Private MCP workflows require a future explicit verified-human identity design, not an implicit token/operator bypass.

## Installation and migration

Read-only bot OAuth scopes required for this boundary are `channels:read` (public privacy/membership), `groups:read` (private privacy/membership) and `users:read` (workspace and active human-account verification). `auth.test` does not require an additional scope. No user token, `users:read.email`, admin scope or membership-writing scope is needed. The bot must already have access to the private channel; this code never joins or changes membership.

An owner reviews/adds the missing scopes in the Slack app and **reinstalls it to the workspace**. Do not broaden OAuth grants automatically. Preserve the usual harness scopes for sending/history separately. Missing scopes fail closed, not back to configured metadata or cached-expired evidence.

Example (synthetic values):

```yaml
webConsole:
  enabled: true
  baseUrl: https://harness.example.net
  cloudflareAccess:
    enabled: true
    issuer: https://example.cloudflareaccess.com
    audience: YOUR_APPLICATION_AUD
  operatorEmails: [operator@example.net] # explicit full configuration/secret administration
  companion:
    enabled: false                     # private reads do not enable sending
    users:
      person@example.net: U0123ABCDEF   # lowercase verified email; no wildcard/default
```

**Migration is intentionally fail-closed:** an old single-operator deployment without verified identity/mapping sees only verifiable public channels. Configure Access validation and the explicit mapping to regain private access; configured channel IDs, loopback, proxy authentication alone, mapping alone and `operatorEmails` alone do not suffice. An artifact-only listener without the harness channel verifier now denies downloads: use the integrated console source rather than reverting to unauthenticated private links.

Administration is an explicit, separate capability: only verified Access accounts in `webConsole.operatorEmails` may reach full configuration and write-only secret administration. Previously, reaching the operator listener was sufficient. Missing capability returns a fixed 403 with migration guidance. These trusted operators can see/edit global configuration (which can itself name channels and change policy); do **not** grant this capability to ordinary viewers. It is not an exemption for private transcripts, files, streams or actions. Host/CLI administration and scoped Slack configurator roles are separate existing operator contracts.

If a channel disappears, check on the trusted host: Access JWT issuer/audience and email, the lowercase mapping, the human's workspace and membership, bot installation/scopes, channel ID visibility and Slack availability. Client diagnostics deliberately do not distinguish missing membership from an unknown private channel or echo Slack errors/channel names. No production credentials, memberships, configuration or deployment are changed by this implementation.

## Evidence validity, revocation and outages

Positive and ordinary negative decisions live for **at most 60 seconds**, measured from verification start, never extended by cache hits. Cache entries are isolated by bot installation/workspace, channel and mapped user. User/mapping or configuration reloads invalidate evidence immediately; in-flight verification from an older configuration cannot populate the new cache. Memory is bounded; eviction requires fresh verification. API errors are not cached as grants. A grant is asked about again from half its lifetime (30 seconds), in the background, while it is still valid: the new answer replaces it, a refusal found that way applies at once, and a check that got no answer (a timeout, a rate limit) leaves the existing evidence to run to its own deadline and is tried again after 5 seconds, or after the wait Slack asked for. So one slow Slack call does not hide channels, and nothing is ever used past its 60 seconds. Callers that ask while a check is in flight share it, the bot's workspace (`auth.test`) is looked up once for all channels, and an answer from Slack that refuses (unknown channel, missing scope) is remembered like any other refusal instead of being asked again on every poll. There is no stale-while-error fallback: an outage after evidence expiry denies private reads/writes, removes channels from listings and closes their streams. Revocation can take the remaining evidence lifetime to be observed; it is not an instantaneous Slack event subscription.

Each HTTP request takes a new filtered source snapshot. Long reads/downloads cannot remain open beyond that snapshot's evidence lifetime. A write (a companion message, an action) is checked when it is admitted and again after its body is read; its answer is a receipt and is not cut off at that deadline, because that would not undo the write and would only leave the sender unable to tell whether it happened. Artifact GET/HEAD recheck after asynchronous opening and GET rechecks immediately before each socket write, including after backpressure. A 250 ms watchdog also terminates blocked/quiet downloads on configuration invalidation and kills their descriptor-owning helper; it is not a replacement for the per-write check. Bytes already handed to the socket or previously downloaded cannot be recalled. Slow request bodies are rechecked before mutations. Per-channel SSE verifies before attaching and before every delivered batch; its periodic tree poll revalidates even when the channel is quiet. Global SSE signatures are computed per viewer: a private-only change emits no invalidation to an unauthorized viewer. Loss of visible membership signals an authorized tree refresh/removal, then a per-channel stream closes. Connections have a maximum **60-second lifetime**, also bounded by the JWT's expiry; reconnects reauthenticate/revalidate. No replay buffer grants access to old events.

## Native state and offline behavior

Shared Swift models keep content and drafts in memory only. Legacy persisted drafts, selected-project and open-thread keys are removed on startup and teardown. Logout, reconnect/account switch, denied reads (401, 403, 404) and a tree removing a project clear retained conversation/context/workspace/attention/workflow views and stop their subscriptions. Request generations prevent late replies from the previous session or revoked project from restoring content. A cached model retained by a view cannot send after invalidation. URLSession uses an ephemeral session, no cookie storage and no URL cache.

The app has no offline private viewer, and it tells a refusal from no answer. A refusal clears the affected content at once. A dropped connection, a timeout or a server error is not evidence of lost access: the error is shown, what is on screen stays, and the request is tried again. The harness ends every event stream after 60 seconds by design; the app reopens it quietly, keeps the history readable meanwhile, and replaces it whole with the first page read on the new stream (a page read on the old stream is never applied). While the harness cannot be reached, the last project list and open conversations stay for at most **two minutes** since the harness last answered the project list; after that everything is cleared until it answers again. The tree is polled every 30 seconds, and every 5 seconds while it is failing. Server evidence can remain valid for 60 seconds; the tree poll and request timeout determine how soon a quiet/offscreen view observes removal. Switching accounts must go through sign-out/reconnect; no sensitive disk cache is reused. This is not remote erasure: screenshots, exports, browser downloads, external backups or data a previously authorized user already saved cannot be recalled.

## Publication and other boundaries

The integrated `/channels/:id/artifacts/...` endpoint (GET and HEAD) now verifies membership too, including slow downloads. Its existing sandbox and filesystem/symlink constraints remain. Stable private artifact links are **not** anonymous publication. Review any independent reverse-proxy/static-file route that exposes the data directory: it is outside the harness listener and must not bypass this gate.

Deliberately published copies on GitHub, Slack file links, static websites/CDNs, explicit shared memory/library content or other exports keep their own audience. Removing a channel from the sidebar does not make such copies private. The public feature website builds only public-safe inventory and never consumes runtime channel data. Do not publish sensitive source content into a public channel/shared resource and expect channel membership checks to reverse that publication.

## Verification

Synthetic multi-user tests exercise the real HTTP listener and signed JWTs, private member/nonmember/unmapped accounts, public channels, guessed IDs, workflow metadata, artifact reads, mutations, global/channel SSE, revocation, pagination, cache expiry, workspace mismatch, unknown privacy, Slack failure and configuration reloads. Existing action/approval and filesystem suites remain applicable. Shared Swift tests cover logout/account switch, revoked-tree eviction, denied reads, failed reads and dropped streams that keep content, the offline grace period and late replies. Real Slack scopes, Slack Connect/Enterprise deployment variations, Cloudflare edge revocation and signed Apple-device behavior require owner-run smoke tests; synthetic tests do not prove those external integrations.
