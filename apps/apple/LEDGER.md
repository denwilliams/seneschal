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

## Verification

- `swift test`: 59 tests pass. 54 are deterministic, 8 for the project surfaces (tolerant decoding, one
  pane failing alone, runs grouped by job, folder paging, no path built from an unlisted name, links
  kept on the harness) and 5 run against the real console server code. Of the deterministic ones, 8 of them for dictation (insert without sending, a second
  composer cannot take over, microphone denied, nothing heard, model failure and retry, cancel).
  The deterministic set also covers (wire decoding, SSE parsing, duplicate and
  out-of-order events, reconnect, bounded history, unauthorized, forbidden, unsupported, uncertain
  send). 4 run against the real console server code over its fixture when `SENESCHAL_TEST_SERVER` is set.
- `xcodebuild` succeeds for `SeneschalMac` and `SeneschalPhone` (simulator).
- Voice: the Mac app transcribed a synthesized recording through the real model and the real composer
  path, word for word apart from "six thirty" becoming "6.30". The model download was 470 MB.
- Mac app run against the mock and against the real console dev server; iPhone app run in the
  simulator against the mock. Evidence in `docs/screenshots/companion-app/`.

## Known gaps

- **Milestone 1 is not complete.** Sending works only against the mock. The harness has no route that
  accepts a message, and adding one needs an identity decision (see `docs/companion-app.md`).
- The real-server checks use the console dev server over fixture data, not a running harness with Slack.
- No credential screen or Keychain storage (deliberately waiting on the identity decision); a harness behind Cloudflare Access is not reachable yet.
- iOS is compile-and-smoke only (the transcript now opens at the newest message, checked on a 2,400 entry conversation).
- Voice has not been tried with a live microphone: the permission prompt needs a person. iPhone voice
  compiles but has not been run. Apple silicon only. The first use downloads the 470 MB model (it took
  about half an hour on this connection); it is not bundled, because that would put it in git or need
  a build step that fetches it. There is no download progress bar, and no spoken replies.
- Milestone 3 is read only. Not there: editing or enabling and disabling a schedule (the server has no
  route, and a schedule's enabled state is not reported), opening file contents, the database browser,
  instructions (not exposed separately), and editing memory. Schedule times are shown in the device's
  time zone beside the job's own zone.
- No decision cards, attachments or notifications.
- No UI tests; view behaviour is covered through the models.

## Website

Unchanged. Nothing user-facing has shipped in the harness, and the app is unreleased.

## Next recommended slice

Once the identity question is answered: the harness send route behind a config flag with tests, then
the token screen and Keychain storage, then Milestone 2 (thread attention and decision cards).
