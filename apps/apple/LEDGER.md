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

## Verification

- `swift test`: 42 tests pass. 38 are deterministic (wire decoding, SSE parsing, duplicate and
  out-of-order events, reconnect, bounded history, unauthorized, forbidden, unsupported, uncertain
  send). 4 run against the real console server code over its fixture when `SENESCHAL_TEST_SERVER` is set.
- `xcodebuild` succeeds for `SeneschalMac` and `SeneschalPhone` (simulator).
- Mac app run against the mock and against the real console dev server; iPhone app run in the
  simulator against the mock. Evidence in `docs/screenshots/companion-app/`.

## Known gaps

- **Milestone 1 is not complete.** Sending works only against the mock. The harness has no route that
  accepts a message, and adding one needs an identity decision (see `docs/companion-app.md`).
- The real-server checks use the console dev server over fixture data, not a running harness with Slack.
- No credential screen or Keychain storage (deliberately waiting on the identity decision); a harness behind Cloudflare Access is not reachable yet.
- iOS is compile-and-smoke only (the transcript now opens at the newest message, checked on a 2,400 entry conversation).
- No Context, Workspace or Scheduled destinations, decision cards, attachments or notifications.
- No UI tests; view behaviour is covered through the models.

## Website

Unchanged. Nothing user-facing has shipped in the harness, and the app is unreleased.

## Next recommended slice

Once the identity question is answered: the harness send route behind a config flag with tests, then
the token screen and Keychain storage, then Milestone 2 (thread attention and decision cards).
