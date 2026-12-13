# Companion app: harness inventory and client contract

Milestone 0 output for the native Mac and iOS companion app in `apps/apple/`. It records what the
harness already offers a native client, where the product is still bound to Slack, and the one write
route added for the app. Build and test commands are in `apps/apple/README.md`; progress is in
`apps/apple/LEDGER.md`.

## What the app reads (existing routes)

Everything the app reads comes from the existing console API under `/console2/api/v1`
(`src/console2/handler.ts`, wire types in `src/console2/api-types.ts`).

| Need | Route | Notes |
| --- | --- | --- |
| Projects and their threads | `GET /tree` | A project is a harness channel. Each channel has a `main` node and thread nodes with state and last activity. |
| History | `GET /channels/:id/threads/:key?before=&limit=` | Newest page first, `nextBefore` is an entry id. Default page 100, maximum 300. Read from the durable store, so it survives relaunch. |
| Live updates | `GET /events?channel=&thread=` (SSE) | `hello`, `tree`, `thread` (message start, text delta, message end, tool start and end, compaction, retry) and `resync`. |

Server limits the client respects: at most 20 event clients, a 15 second keep-alive, and a 60 second
stream lifetime after which the client reconnects. The app follows only the main conversation and the
one open thread of the selected project.

Reconnect is by reconciliation, not replay. On `hello` or `resync` the client reads the newest page
again, merges by entry key and drops its streaming preview, so a missed or repeated event cannot
duplicate or lose a message.

The read-only project panes use `/channels/:id/memory` and `/extend` (Context), `/workspace?path=&offset=`
and `/artifacts` (Workspace), and the `schedules` and `scheduleRuns` of `/tasks` (Scheduled). Memory text
is shown as plain text, folder paths are only ever built from names the server listed, and a published
file opens in the browser only when its address stays on the connected harness.

What needs a person is read from the blocked conversations, blocked tasks and job runs of `/tasks`, from
`/channels/:id/workflows`, and from `/workflows/:runId` for the guidance, reason and risk of a parked
run (at most six detail reads per refresh). The app reads them again only when the tree reports a
change for that project, never on a timer of its own. The approvals in the `/tasks` timeline are not
used, because a request and its decision cannot be paired reliably there. Showing a card
reads only, so opening the app, reconnecting or drawing a card cannot start or repeat work.

### Acting on a decision

Decided by the owner on 2026-12-05: the app may act. It adds no route and no authority. It calls the
console's existing action route (`POST /channels/:id/workflows/:runId/actions/:action`,
`src/console2/actions.ts`), which the operator turns on with `webConsole.actions`, and it offers only
the actions the harness lists for that run in `guidance.actions`. With actions off, cards stay read
only.

- Each action asks for confirmation that names the work and what will happen, and is then sent once.
  The app never repeats it: a lost answer is shown as "outcome unknown" and the cards are read again.
- The harness decides what is still valid. A stale action (the run moved on, someone decided in
  Slack) is refused with its own words, which the app shows. Its own lock stops a double request.
- Merge approval keeps its Slack verification. The app asks to be verified, shows the challenge, and
  the person confirms it in the run's Slack thread as a current approver. Only then does the harness
  offer approve and decline. The verification value is the one a browser holds as a cookie; the app
  keeps it in memory only, takes it only from the answer to a verify request, and it lasts ten minutes.
- Decided by the owner on 2026-12-05: a mapped person may approve from the app without the Slack
  challenge, when the operator sets `webConsole.companion.approveMerges: true` (default false; it
  needs `companion.enabled` and `webConsole.actions`). The verified Access email is mapped through
  `companion.users` to a Slack user, and the harness treats that user as the approver for the run's
  current wait and reviewed commit. The repository's approver rules and the channel allow-list still
  decide whether that user may approve, the service checks again at the moment of the decision, and
  the merge gate re-checks the commit. The decision is bound to what the person saw: the run's
  `mergeVerification.snapshot` names the reviewed commit and the approval wait, approve and decline
  must send it back as `{"snapshot": "..."}`, and a missing or changed one is refused with `409`
  (a confirmation left open across a new review round cannot approve the new commit). The app sends
  the snapshot of the card the person confirmed and sends nothing if the card has changed since.
  The audit record carries `approver`, `approverVia: "cloudflare_access"`, `head` and `accessEmail`. It applies to the web console too, since it is the same
  route. The trade-off: whoever holds that person's Access session can approve merges.
- Deploy approval and more review rounds are not console actions, so the app can only stop those runs.
- Every action is written to the factory audit record as a console action with its remote address
  and, behind Cloudflare Access, the verified account's email (`accessEmail`). The email grants nothing.
- A blocked task record (a "Work is blocked" card) can be dismissed. This is the one route added for
  cards: `POST /channels/:id/tasks/:taskId/actions/dismiss` with `{"alike"?: ["<taskId>", ...]}`, behind the same
  switch, header, origin check, rate limit and audit record as the other actions. It marks the record
  `abandoned` with the detail "Dismissed from the console." and, with `alike`, the other blocked
  records of the same work in that channel that the request names (a job that hit the same wall on
  every run). The records are named by the client from the card the person confirmed, never found
  at the time of the request, so one that appeared after they looked stays. A named record that is
  not blocked, not the same work, or not in that channel is left alone. Only a `blocked` record of
  that channel is accepted; work that is waiting on something running, or in progress, is refused.
  Nothing is deleted and nothing is posted to Slack; a later reply in the thread starts a new record.
  `/tasks` marks such records `dismissable` when actions are on, and the app offers the button only then.
- Not offered: starting a run, polling intake, and the stop and bump controls of task workflows.

Who may act must first pass the shared channel membership boundary, as for the web console, in addition to the existing action and approver restrictions. Passing Access alone is not private-channel authorization.

A tool call card normally carries the tool's name and outcome only. The one exception is a settled,
successful `spawn_thread` call: its card also carries `thread` (the new thread's key, checked against
the timestamp shape) and `title` (the summary, at most 160 characters, left out when redacted). That
is how the main conversation links a task to its thread without guessing from timing.

Not yet used: `/channels/:id/{session,tools,state,lists,database,timeline,factory}`. There is no
route to edit or enable a schedule, to read a workspace file's contents, or to read instructions.

## Where the product is bound to Slack

- **Message admission.** A turn only starts from a Slack event: `handle` in `src/slack/app.ts` leads to
  `runAgent` and `runAgentTurn`. Request ids are `slack:<channel>:<ts>`, the speaker is a Slack user id,
  and the answer is written through `SlackResponseStream` and the delivery ledger.
- **Thread creation.** `spawn_thread` publishes a Slack root message, and the thread key is that
  message's timestamp. This fits the product rule that threads are created by the agent.
- **Identity.** Merge approvals and other privileged actions need a verified Slack identity.
- **Scheduled work and announcements** post to Slack channels.

Until the companion route below is turned on, no HTTP route accepts a message: the server answers
`GET /capabilities` with `sendMessage: false` (older servers with 404) and the app stays read only.

## Security model

- Host allow-list (loopback, the bind host, the configured base URL host) and an Origin check.
- Optional Cloudflare Access, verified by the harness on every request (`src/console/cloudflare-access.ts`).
- The MCP endpoint has its own bearer token, unrelated to the app.
- Shared APIs verify Slack privacy and human membership server-side for every channel, including listings, workflow metadata, writes, streams and artifact downloads. DMs are omitted. See [Private-channel access](private-channel-access.md) for scopes, identity mapping, migration, the configurable evidence lifetime (one hour by default) and outage behavior.
- Private reads require verified Access identity and `companion.users` mapping even when sending is disabled. Full configuration/secret administration separately requires `webConsole.operatorEmails`; this never bypasses membership.
- Native content/drafts are memory-only; denied reads, revocation, sign-out and account changes clear retained sensitive models and subscriptions. A dropped connection or a failed read keeps what is on screen and retries; with the harness unreachable for two minutes everything is cleared. Previously exported copies cannot be erased remotely.

The app never renders secret values, allows plain HTTP only for local networking, and runs sandboxed
with outbound network access only.

## Sending: identity and contract

Decided on 2026-12-05: **Cloudflare Access carries the identity.** Other options can be added later.

```yaml
webConsole:
  enabled: true
  baseUrl: https://harness.example.net
  cloudflareAccess: { enabled: true, issuer: https://your-team.cloudflareaccess.com, audience: AUD_TAG }
  companion:
    enabled: true                 # default false
    users:
      you@example.com: U0123ABCDEF   # verified Access email (lowercase) to Slack user id
    approveMerges: false          # default; true lets a listed approver decide merges without the Slack challenge (needs actions: true)
```

`companion.enabled` is refused at config validation unless `webConsole.enabled` and
`cloudflareAccess.enabled` are both on, so a loopback or otherwise unauthenticated listener can never
accept a message. Only an email in `users` may send. There is no default user and no wildcard.

```
GET  /console2/api/v1/capabilities
  200 {"apiVersion": 1, "features": {"sendMessage": true | false}, "reason"?: "..."}

POST /console2/api/v1/channels/:id/threads/:key/messages
  Idempotency-Key: 16 to 64 letters, digits or hyphens     required
  Content-Type: application/json
  {"text": "..."}                                          1 to 8000 characters
  202 {"requestId": "slack:<channel>:<ts>", "status": "accepted" | "duplicate", "disposition": "started" | "queued"}
  401 no session, 403 not allowed, 404 unknown or off, 409 not a live conversation, 429, 502
```

What the harness does with an accepted message (`src/slack/app.ts`, `companionSend`):

1. Verifies privacy and the mapped human's Slack membership at the shared HTTP boundary, then maps the verified email to that Slack user and applies the channel's own `allowUsers`.
   Direct messages are refused.
2. Resolves the target. `main` or the current front conversation posts at the channel root; an
   existing agent-created thread gets a reply in that thread. The app cannot create a thread.
3. Posts the text into Slack as the bot, attributed ("from the companion app") to the person, with
   mentions and link parsing off. Slack stays the canonical record.
4. Runs the normal pipeline with that post's timestamp, as the mapped user, exactly as if the person
   had typed it in Slack. Queueing and steering behave the same.

It does not simulate a Slack event and exposes no Slack-only function: merge and deploy approvals
still need a real Slack interaction. The route has its own rate limit per user, a same-origin check,
and never echoes message text in an error.

`GET /tree` now also reports `front` on a channel: the key of the conversation that channel-root
messages join. The app shows that as the main conversation.

### Sign-in from the app

An identity provider will not run in an embedded web view, so the app opens the system sign-in sheet
(`ASWebAuthenticationSession`) at `GET /console2/api/v1/companion/session?state=<random>`. Cloudflare
Access signs the person in first. The harness then shows a consent page, and only after a same-origin
button press redirects to `seneschal-companion://access-session` with the state and the request's own
Access token. The app checks the state, stores the token in the Keychain, and sends it as
`cf-access-token` (for the Cloudflare edge) and `cf-access-jwt-assertion` (for the harness).

Things to know:

- Sign-in requires a server-verified Access identity, independently of `companion.enabled`, the send service or the Slack mapping. Read-only mapped members may read their private channels; unmapped viewers may read only verified public channels. The consent page and token handoff grant no new read, send or action authority.
- The callback is a custom URL scheme, which iOS and macOS do not reserve for one app. The app only
  takes the token inside the sign-in sheet it opened and only with the state it made, so another
  app cannot push a session in. The remaining risk runs the other way: if someone opens the sign-in
  link in an ordinary browser on a device where another app has claimed the same scheme, and presses
  Continue, that app receives the token. The consent page says to continue only when the app asked.
  Closing this needs a universal link (an associated domain), which needs a signed app and a hosted
  association file, so it is left as a decision for the operator.
- The app holds the person's own Access session token for that application, with the same lifetime
  and the same reach as their browser session. It is in the Keychain, never in files or logs. When it
  expires or is revoked the app returns to the sign-in screen.
- A harness without server-verified Access identity can show only Slack-verified public channels under its existing deployment restrictions. It has no private-channel or HTTP administration bypass; see the migration guide above.

### Limits

- Duplicate protection is durable. Each request is written to `companion-sends.json` in the data
  directory as pending before Slack is called and as accepted once Slack took it (a hash of the
  request, its receipt and a time; never the text). A repeated key gets the first receipt, also after
  a restart. A request still pending after a restart was interrupted, so it is answered `409` and
  never posted again: the person checks the conversation before resending. If the record cannot be
  read or written, nothing is sent. Records are kept for seven days.
- The post goes through its own Slack client that sends each call once (`src/slack/companion-client.ts`).
  The general client retries a request whose answer was lost, which would post a stored message a
  second time before the harness heard of any failure. Other Slack calls keep their retries.
- Only an answer from Slack itself counts as "not sent" (`502`, and the key may be used again). A
  timeout or a dropped connection says nothing about whether Slack stored the message, so the
  request stays pending: every repeat of that key, including the app's own automatic retry, is
  answered `409` and never posted again. The person checks the conversation and, if it is not
  there, sends it as a new message. A message posted to Slack just before a crash is in the channel
  but its turn did not start.
- Not yet run against a real Cloudflare Access application or a harness connected to Slack. Covered by
  deterministic tests on both sides and a simulator run against the mock in `--access` mode.

## Voice input

Dictation is client only. Audio is captured in memory, transcribed on the device with Parakeet, and
placed in the composer as text, so the harness sees an ordinary message. The only network use is the
one-time model download from Hugging Face. See `apps/apple/README.md`.

## Not supported yet

Other identity options, editing anything in Context, Workspace or
Scheduled, attachments, notifications, and search.
