# Companion app: harness inventory and client contract

Milestone 0 output for the native Mac and iOS companion app in `apps/apple/`. It records what the
harness already offers a native client, where the product is still bound to Slack, and the one new
contract the app needs. Build and test commands are in `apps/apple/README.md`; progress is in
`apps/apple/LEDGER.md`.

## What the app uses today (no server changes)

Everything the app reads comes from the existing console API under `/console2/api/v1`
(`src/console2/handler.ts`, wire types in `src/console2/api-types.ts`).

| Need | Route | Notes |
| --- | --- | --- |
| Projects and their threads | `GET /tree` | A project is a harness channel. Each channel has a `main` node and thread nodes with state and last activity. |
| History | `GET /channels/:id/threads/:key?before=&limit=` | Newest page first, `nextBefore` is an entry id. Default page 100, maximum 300. Read from the durable store, so it survives relaunch. |
| Live updates | `GET /events?channel=&thread=` (SSE) | `hello`, `tree`, `thread` (message start, text delta, message end, tool start and end, compaction, retry) and `resync`. |

Server limits the client respects: at most 20 event clients, a 15 second keep-alive, and a 30 minute
stream lifetime after which the client reconnects. The app follows only the main conversation and the
one open thread of the selected project.

Reconnect is by reconciliation, not replay. On `hello` or `resync` the client reads the newest page
again, merges by entry key and drops its streaming preview, so a missed or repeated event cannot
duplicate or lose a message.

The read-only project panes use `/channels/:id/memory` and `/extend` (Context), `/workspace?path=&offset=`
and `/artifacts` (Workspace), and the `schedules` and `scheduleRuns` of `/tasks` (Scheduled). Memory text
is shown as plain text, folder paths are only ever built from names the server listed, and a published
file opens in the browser only when its address stays on the connected harness.

Not yet used: `/channels/:id/{session,tools,state,lists,database,timeline,factory,workflows}`. There is no
route to edit or enable a schedule, to read a workspace file's contents, or to read instructions.

## Where the product is bound to Slack

- **Message admission.** A turn only starts from a Slack event: `handle` in `src/slack/app.ts` leads to
  `runAgent` and `runAgentTurn`. Request ids are `slack:<channel>:<ts>`, the speaker is a Slack user id,
  and the answer is written through `SlackResponseStream` and the delivery ledger.
- **Thread creation.** `spawn_thread` publishes a Slack root message, and the thread key is that
  message's timestamp. This fits the product rule that threads are created by the agent.
- **Identity.** Merge approvals and other privileged actions need a verified Slack identity.
- **Scheduled work and announcements** post to Slack channels.

There is no HTTP route that accepts a message. The real server answers a `POST` to an unknown console
route with 405 and `GET /capabilities` with 404, and the app treats both as "read only".

## Security model today

- Host allow-list (loopback, the bind host, the configured base URL host) and an Origin check.
- Optional Cloudflare Access. The verifier requires a non-empty `sub`, so a service token is unlikely to pass.
- The MCP endpoint has its own bearer token. Nothing is issued for a native app.
- The stream redacts direct messages.

The app never renders secret values and stores no credential yet. It allows plain HTTP only for local
networking, and runs sandboxed with outbound network access only.

## Proposed write contract (client and mock only)

Implemented in the Swift client and in `apps/apple/MockHarness/server.mjs`. **Not implemented in the
harness**, because it needs an identity decision (below).

```
GET  /console2/api/v1/capabilities
  200 {"apiVersion": 1, "features": {"sendMessage": true}}

POST /console2/api/v1/channels/:id/threads/:key/messages
  Idempotency-Key: <uuid>            required
  Authorization: Bearer <token>      when the harness requires one
  {"text": "..."}
  202 {"requestId": "...", "status": "accepted" | "duplicate", "disposition": "started" | "queued"}
  401 / 403 / 404 / 409 with {"error": "..."}
```

The user entry in the transcript carries the same `requestId`, which is how the client confirms a
message whose response it never saw. A send with an uncertain outcome is retried with the same key.
The app does not simulate Slack events and does not create threads.

## Decision needed before the server side

How is a message from the app authorized and attributed? This is a stop-and-ask item in the spec
(identity model, data access). One candidate, not chosen: an operator-configured app token mapped to
the owner's identity, with the harness mirroring the message into the Slack channel and running the
normal pipeline under a `companion:<idempotency key>` request id, so there stays one canonical
conversation.

## Voice input

Dictation is client only. Audio is captured in memory, transcribed on the device with Parakeet, and
placed in the composer as text, so the harness sees an ordinary message. The only network use is the
one-time model download from Hugging Face. See `apps/apple/README.md`.

## Not supported yet

Sending against a real harness, a credential screen and Keychain storage, editing anything in Context,
Workspace or Scheduled, decision cards, attachments, notifications, and search.
