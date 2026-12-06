# Shared conversation titles

Ordinary conversation threads in the web console and Mac app use the same canonical,
channel-local title from the harness. Navigation and the open conversation header use
this metadata; clients do not read a parent transcript to reconstruct a name. IDs,
routing, Slack posts and history never change when a title changes.

## Naming policy

Naming is deliberately **extractive**, not an extra LLM call: choose the first useful
phrase (at least three words, up to 80 characters) from the opening user turns.
Greetings, empty/generic messages, tool results and assistant reasoning are not sources.
Only raw entries after the thread’s fork boundary are read; inherited coordinator or
other-topic history is excluded. The Slack live-message frame is separated from its
one-time history preamble. Factory status context inside the speaker frame is removed
as a complete paragraph before considering user words, including multiline context and
JSON containing brackets. Unknown or incomplete history/system wrappers retain the safe
fallback rather than exposing later internal lines as a topic.
A useful summary supplied to `spawn_thread` is saved as an explicit title immediately.
Legacy spawn transitions recover that summary lazily. Main/coordinator, scheduled,
dream and subagent conversations keep their existing special labels.

Automatic titles are stable after publication, including ordinary follow-ups and resets.
Manual titles always win over background extraction and legacy-summary recovery.
The tradeoff for avoiding provider calls is simple phrases rather than semantic rewrites;
short or ambiguous openings may keep their date fallback until renamed or more context
arrives. No provider permission, service, token usage or accounting path is added.

## Bounded lazy backfill and failures

An authorized non-DM tree read schedules maintenance after yielding to the event loop;
no title work is awaited by a list response or agent reply. The existing live tree poll
also drives this maintenance while a client is connected. One job per open channel store
coalesces duplicate requests. There is no startup migration or global worker.

Each batch recovers at most 20 persisted spawn transitions (with a durable scan cursor),
examines at most 150 sorted route keys in round-robin order (also durably resumed), and
attempts extraction for at most four ordinary threads. This includes old/hidden routes,
not only the newest visible navigation nodes. Each attempt reads at most 24 raw entries,
and only the first 4,000 characters and six non-empty lines of each candidate input.
Empty, unavailable or unhelpful inputs retain the existing fallback.

The conversation ID plus admitted-request count is recorded **before** extraction so
unchanged input is not retried, including after failure or restart. A later admitted
request or reset permits another attempt for an unnamed thread. An interruption after
claiming an attempt can therefore leave a fallback until new context or a manual rename;
this is intentional at-most-once best-effort maintenance, not a durable model task.
Failures do not log transcript text or break replies. A store waits for its one bounded
maintenance job before closing.

## Renaming and access

With `webConsole.actions: true`, use the pencil beside an ordinary thread’s header in
the web console or Mac app. It changes metadata only; it never edits a user's Slack post.
The clients share `POST /console2/api/v1/channels/:channel/threads/:key/title` with strict
JSON `{ "title": "Garden timer repair", "revision": 1 }` and `x-console-action: 1`.
Titles must be trimmed, single-line plain text, 1–120 UTF-16 code units, include a letter
or number, and contain no angle brackets, controls, bidi or invisible format characters.
Clients render titles as text, not HTML or Markdown.

Writes use the existing externally protected console listener, allowed Host/origin,
same-site/custom-header, action opt-in, body-size and per-caller rate-limit guards.
This is console metadata editing, not companion message sending or factory approval;
it does not require or grant permission to post into Slack. Cloudflare Access protection,
when configured, is enforced by the shared server middleware. Direct-message titles
are neither generated from listing requests nor returned in tree/transcript responses,
and DM renames are forbidden. Title reads, writes and maintenance also exclude
unconfigured/rejected channels, even if an old runtime is still open. Live tree
events only signal a refetch under the same authorization/redaction boundary.

Each title has a source (`auto`, `explicit`, `manual`) and revision. Competing manual
editors must refresh on HTTP 409; there is no blind retry. A manual draft opened on a
fallback (revision zero) may override the first automatic publication, even if that
publication commits just before saving. Background commits recheck current metadata,
so a manual edit during extraction cannot be overwritten. Successful renames invalidate
the tree route cache; connected clients see them through the existing tree-change feed.
Title documents are per-channel session metadata, not fork-inherited prompt content.
An older thread outside the bounded navigation tree can still display and edit its
canonical name through its own authorized transcript snapshot.

## Operations and verification

No config/schema migration, external service or Slack scope is needed. Disable console
actions to turn off manual writes; rolling back the code restores legacy display without
deleting conversation state or the additive title documents.

Backend tests cover durable/restarted naming, bounded work, hidden routes, explicit
summaries, failed/empty input, concurrent manual updates, identity/history preservation,
API validation and authorization/redaction. Browser tests in
`web/console2/e2e/thread-titles.spec.ts` check navigation, headers, refresh, conflicts,
read-only mode and synthetic light/dark desktop/mobile screenshots. Shared Apple wire,
model and presentation tests cover the same canonical metadata and rename contract.
Run `swift test` in `apps/apple/Packages/SeneschalCore` and build both Xcode targets on
macOS; Linux-only factory runs cannot verify native SwiftUI layout or Xcode builds.
