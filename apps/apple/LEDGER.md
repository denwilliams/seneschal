# Implementation ledger

## Adopted defaults (spec section 12)

Personal single-user app; one canonical conversation per project; projects are the existing harness
channels; same repository; local Mac builds; inspect-first context; in-app attention only.

## Completed slices

1. **Milestone 0 spike.** Route and Slack-coupling inventory (`docs/companion-app.md`), `apps/apple`
   skeleton, shared `SeneschalCore` package, Mac target, compiling iOS target, synthetic mock harness.
2. **Milestone 1, read and follow (real server).** Connect to a harness, list projects, open the main
   conversation, page older history, follow live output, open an agent-created thread beside the main
   conversation, reconnect by reconciliation. Honest read-only composer when the harness cannot accept
   messages.
3. **Milestone 1, send (mock only).** Composer with an explicit target, idempotent send, queued
   state, retry with the same key after an uncertain outcome, discard of a failed message.
4. **Voice input (dictation).** A microphone in the composer on Mac and iPhone. Speech is transcribed
   on the device with Parakeet TDT 0.6b v3 (FluidAudio, Core ML) and becomes editable composer text.
   It never sends on its own; replies stay text. Needs no server change.
5. **Milestone 3, read only (real server).** Context (saved memory, skills, connectors, subagents, jobs,
   knowledge), Workspace (folder browsing and published files) and Scheduled (jobs, timing, next and
   last run, last error, recent runs). A segmented detail pane on the Mac, a project menu on iPhone.
   Uses existing routes only: `/memory`, `/extend`, `/tasks`, `/workspace`, `/artifacts`.

6. **Milestone 1, send (harness).** Identity decided on 2026-12-05: Cloudflare Access. The harness has
   `webConsole.companion` (off by default, needs Access, explicit email to Slack user map), a
   `/capabilities` route and the message route, which mirrors the text into Slack with attribution and
   runs the normal pipeline. The app signs in through the system sheet, keeps the Access session in
   the Keychain, returns to sign-in when it ends, and uses the channel's front conversation as main.

7. **Milestone 2, read only (real server).** A thread the agent starts shows in the main conversation
   as a task card with its title and live state, and opens the thread. Runs waiting on a merge,
   deploy, review rounds, a question or a failed stage, and blocked conversations and tasks, show as
   decision cards under "Needs you" and at the top of their thread: the action, the work, the pull
   request, risk and reviewed revision, and where it is decided. Cards only explain and link. One
   small server change: a `spawn_thread` card names the thread it opened.

8. **Durable duplicate protection for sends (harness).** Requests are recorded on disk before Slack is
   called, so a retried key is answered from the record after a restart, and a send interrupted by a
   restart is refused with its outcome marked unknown instead of being posted again.

9. **Milestone 2, actions (owner decision 2026-12-05: "add actions").** A decision card offers what the
   harness lists for its run: retry, skip, go back to a stage, stop, answer a question, read the issue
   again, and merge approve or decline after Slack verification. Each is confirmed, sent once through
   the console's existing action route, and the cards are read again whatever comes back. The harness
   change is one audit field (the Access account's email).

## Verification

- `swift test`: 89 tests, 0 failures. 83 are deterministic: conversations (wire decoding, SSE parsing,
  duplicate and out-of-order events, reconnect, bounded history, unauthorized, forbidden, unsupported,
  uncertain send), sign-in (callback checks, expired and refused sessions, relaunch, a session ending
  while open, sign out), dictation, the project panes and attention (card building, no card decides, one card per thread,
  https links only, refresh only on a tree change, a failed read keeps the cards) and actions (only
  what the harness offers, sent once, two taps send one, refused and lost answers, answer and stage
  checks, merge only after verification, the action request on the wire, the verification value). 6 run against the real console server code
  when `SENESCHAL_TEST_SERVER` is set, and are skipped otherwise.
- Harness: `src/console2/console2.test.ts`, 63 tests pass, including the `spawn_thread` card.
- Harness: `src/console2/companion.test.ts` and `src/slack/companion.test.ts`, 18 tests pass (off by
  default, unauthorized, forbidden, duplicate including concurrent, request guards, rate limit,
  attribution, thread reply, queued, refusals admit nothing, session handoff, repeat after restart, interrupted send, unreadable record). `npm run typecheck` is
  clean. The full `npm test` on this Mac has 26 failures in sandbox, keychain and store suites that
  fail the same way without this change.
- `xcodebuild` succeeds for `SeneschalMac` and `SeneschalPhone` (simulator).
- Voice: the Mac app transcribed a synthesized recording through the real model and the real composer
  path, word for word apart from "six thirty" becoming "6.30". The model download was 470 MB.
- Mac app run against the mock and against the real console dev server; iPhone app run in the
  simulator against the mock, including sign-in, consent, and an authenticated send in `--access`
  mode. Evidence in `docs/screenshots/companion-app/`.

## Known gaps

- **Milestone 1 is not signed off.** Sending has not been run against a real Cloudflare Access
  application or a harness connected to Slack, and there is no fresh Mac window evidence for sign-in
  (the Mac screen was locked; the iPhone simulator run stands in).
- A send whose Slack post got no clear answer keeps its key spent and is never posted again; the
  person checks the conversation. A message posted just before a crash is in Slack but its turn did
  not start.
- Single user only for now (deferred by the owner on 2026-12-05): nothing checks Slack channel
  membership, so anyone admitted by Access can read every configured channel, and anyone listed in
  `companion.users` can send into a private channel they are not in. Add a membership check before
  letting other people in.
- Access is the only identity option. A harness without Access is read only.
- iOS is compile-and-smoke only (the transcript now opens at the newest message, checked on a 2,400 entry conversation).
- Voice has not been tried with a live microphone: the permission prompt needs a person. iPhone voice
  compiles but has not been run. Apple silicon only. The first use downloads the 470 MB model (it took
  about half an hour on this connection); it is not bundled, because that would put it in git or need
  a build step that fetches it. There is no download progress bar, and no spoken replies.
- Milestone 3 is read only. Not there: editing or enabling and disabling a schedule (the server has no
  route, and a schedule's enabled state is not reported), opening file contents, the database browser,
  instructions (not exposed separately), and editing memory. Schedule times are shown in the device's
  time zone beside the job's own zone.
- **Milestone 2 is not signed off.** Actions have only been run against the mock (`--actions`) and in
  unit tests, not against a real factory run, real Slack verification or `webConsole.actions` on the
  real harness. The audit email has no test of its own (the action tests run without Access).
  Deploy and review-round approvals stay in Slack. Task workflow stop and bump, starting a run and
  timeline approvals are not in the app. A card can lag a decision made in Slack until the next tree
  update; acting on it then is refused by the harness.
- Fixed: on iPhone the main conversation opened one message short of the newest. The transcript now follows the end while its rows are first measured (1.5 s, or until the person scrolls). Checked in the simulator against the mock.
- Live check 2026-12-05: against the real harness host the Mac app reaches the Cloudflare Access sign-in screen. Later the same day the owner deployed the branch, turned `webConsole.companion` on and signed in: real projects, main conversation and blocked-work cards loaded on the Mac. That run found and fixed: the sign-in page refusing its own Continue (Origin: null under no-referrer), the sidebar footer drawn over the last project, Slack link and mention markup shown raw, and months-old blocked cards leading the list (now folded under "Waiting more than two weeks"). Untitled threads still show the harness's timestamp label; the tree route gives nothing better. The owner then sent in a side thread, after which the harness reported that project's store as not open (cause not established from here; the harness retires a store after a store failure, a grant, or tools missing at open, and reopens it on the next message). The app used to lock the composer in that state, which left no way to wake the project from the app; it now leaves sending on and says so. After a relaunch the session persisted (no second sign-in) and merge cards showed Verify in Slack and Stop Run from the live harness, but no action has been pressed live. The owner then asked why he could not approve from the app and accepted Access as the approver identity ("cloudflare auths users so it seems fine"): `webConsole.companion.approveMerges` (off by default) lets a mapped approver decide without the Slack challenge. Server tests cover it (`src/console2/access-approve.test.ts`); not yet run live. The website feature text was updated for it. Nine console2 tests (admin Keychain, lists) fail on this Mac before and after this change. Repeat blocks of one job are now one card, and a card with buttons folds the harness's other routes away.
- Dismiss, 2026-12-05 (the owner: "dismiss"): blocked task records had no way out except a reply in their Slack thread, so old ones piled up. A console action now marks one abandoned, with the earlier records of the same work, and the card has a Dismiss button with confirmation. Server test in `src/console2/actions.test.ts`; app tests in `DismissTests`; run in the iPhone simulator against the mock (`--actions`). Not run live. Blocked conversations (the `blocked:` cards, from recovery) are a different record and cannot be dismissed.
- Review of the pull request, 2026-12-06, two findings fixed. (1) An Access merge decision was bound to the run's state when the POST arrived, not to what the person confirmed. The run now offers an approval snapshot (reviewed commit and wait), approve and decline must send it back, a missing or changed one is refused, and the app carries the snapshot of the confirmed card through its confirmation (`src/console2/access-approve.test.ts`, `MergeSnapshotTests`). (2) A Slack post with no clear answer cleared the send record, so the app's automatic retry could post twice. Only a refusal from Slack itself frees the key now; an unclear outcome keeps it spent and repeats are answered 409 (`src/slack/companion.test.ts`). Re-review found the Slack client itself retried a lost answer below that logic; the companion post now goes through a client that sends once, tested through the real client with an injected transport. Neither has been run live.
- The Mac self-capture draws user bubbles, code blocks and task cards as blank white boxes; the
  iPhone screenshots show them properly.
- No attachments or notifications.
- No UI tests; view behaviour is covered through the models.

## Website

`website/features.json` has a `companion-send` entry for the opt-in harness route. The app itself is
unreleased and is not advertised. The `spawn_thread` card field is internal to the console API and
changes nothing a visitor or web console user sees, so the website is unchanged for slice 7. Slice 8
is a reliability fix inside the existing `companion-send` capability; its card is still accurate.
Slice 9 uses the console's existing actions from an unreleased client and adds one audit field, so
there is no new harness capability to advertise.
Dismiss adds a console action; the `factory-console` entry now names it.

## Next recommended slice

A live check against the real harness behind Access, with `webConsole.actions` on for one real run.
- Own review, 2026-12-06: went through every route that sends, approves or dismisses, asking how it could fire twice, stale, or for the wrong person. Found and fixed: a dismissal with `alike` chose the other records at the time of the request, so a confirmation for three could retire a fourth that arrived since; it now names the records, from the card as confirmed (server test, `testADismissalNamesOnlyTheRecordsTheConfirmedCardStoodFor`). Dismiss no longer accepts `waiting` records, which the app never offered. Known and left: a send key is one message per channel and person, so the same key with different text or aimed at another thread is answered as a duplicate (the app's key is the message's own id). I first added the thread to that identity and the reviewer showed it made records from the earlier build invisible, so a retry across an update posted twice; reverted in the next commit, with a test that reads a ledger file as the first build wrote it. The identity that is hashed to disk does not change shape without a migration; the sign-in callback is a custom scheme (see `docs/companion-app.md`).
