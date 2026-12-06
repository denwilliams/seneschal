# Seneschal companion app (macOS and iOS)

A native client for the harness. Product inventory and the client contract are in
`docs/companion-app.md`; progress is in `LEDGER.md`.

```
Packages/SeneschalCore   models, HTTP and SSE client, conversation state, app model, tests
SharedUI                 SwiftUI views used by both apps
Speech                   microphone capture and the on-device Parakeet recognizer (FluidAudio)
macOS, iOS               the two app targets
MockHarness/server.mjs   deterministic synthetic harness for development and screenshots
project.yml              xcodegen spec (the .xcodeproj is generated, not committed)
```

## Build and test

Needs Xcode and `xcodegen` (`brew install xcodegen`).

```bash
cd apps/apple/Packages/SeneschalCore && swift test
```

```bash
cd apps/apple && xcodegen generate
```

```bash
xcodebuild -project Seneschal.xcodeproj -scheme SeneschalMac -derivedDataPath build build
```

```bash
xcodebuild -project Seneschal.xcodeproj -scheme SeneschalPhone -destination 'generic/platform=iOS Simulator' -derivedDataPath build build
```

Builds are signed ad hoc for local use. No signing identity or provisioning is configured.

## Run against a harness

Mock, with sending (`--read-only` turns sending off):

```bash
node apps/apple/MockHarness/server.mjs --port 4031
```

Add `--actions` to imitate an operator who turned console actions on: decision cards then offer
retry, skip, stop, answer and the merge verification flow (the mock confirms the Slack challenge by
itself after six seconds).

Mock behind a pretend Cloudflare Access (`--access`): every request needs a session, and the app goes
through the sign-in sheet and consent page. The token is synthetic and unsigned.

```bash
node apps/apple/MockHarness/server.mjs --port 4031 --access
```

The real console server code over its fixture, read only:

```bash
node --experimental-strip-types src/console2/dev-server.ts 4020
```

Enter the address in the app's connect screen, or launch a debug build with
`SENESCHAL_SERVER=http://127.0.0.1:4031`. The integration tests against a real server are opt-in:

```bash
cd apps/apple/Packages/SeneschalCore && SENESCHAL_TEST_SERVER=http://127.0.0.1:4020 swift test
```

## Workflow runs

Choose **Workflows** in the Mac detail-pane menu (or the iPhone Project menu) to
inspect running, waiting and recent factory/custom runs independently of Threads.
See [workflow browsing, limits and synthetic captures](../../docs/native-workflows.md).

## Signing in

A harness behind Cloudflare Access answers without a session, so the app shows a sign-in screen and
opens the system sign-in sheet. The session is kept in the Keychain (debug launches that use
`SENESCHAL_SERVER` keep it in memory). Sending also needs `webConsole.companion` turned on in the
harness; see `docs/companion-app.md`.

## Screenshots

`scripts/mac-screenshot.sh <out.png> [VAR=value ...]` launches the debug Mac app, captures its own
window and exits. The variables are listed in `macOS/DevelopmentHooks.swift` (debug builds only).

## Voice input

The composer has a microphone (Shift-Command-D on the Mac). Speech is turned into text on the device
with Parakeet TDT 0.6b v3 through the FluidAudio package, and lands in the composer as editable text.
It never sends on its own. On the Mac, replies stay text-only unless you enable **Speak replies** in that conversation.

- Apple silicon only. Elsewhere the microphone is hidden.
- The model is not in the repository or the app bundle. The first use downloads it from Hugging Face
  (`FluidInference/parakeet-tdt-0.6b-v3-coreml`) into the app's Application Support folder; after that
  it works offline. Audio is held in memory only and never leaves the device.
- To exercise the whole path without speaking, put a recording in the debug app's temporary directory
  and launch with `SENESCHAL_DICTATE_FILE=<name>`; the transcript is printed. `say -o` makes a recording.

## Optional spoken replies (Mac)

Enable **Speak replies** in a conversation to hear newly completed assistant replies using native
macOS synthesis. It is not saved or shared with background conversations; navigation/window
activation changes reset it. **Stop speaking** or **Escape** dismisses audio without removing the
text or disabling the next reply. Starting dictation stops output; replies finishing while dictation
is busy stay silent. No conversational interruptions/barge-in or automatic submission are added.
See [voice requirements, privacy, tests and native smoke steps](../../docs/native-spoken-replies.md).
