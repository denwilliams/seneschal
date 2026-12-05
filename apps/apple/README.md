# Seneschal companion app (macOS and iOS)

A native client for the harness. Product inventory and the client contract are in
`docs/companion-app.md`; progress is in `LEDGER.md`.

```
Packages/SeneschalCore   models, HTTP and SSE client, conversation state, app model, tests
SharedUI                 SwiftUI views used by both apps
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

The real console server code over its fixture, read only:

```bash
node --experimental-strip-types src/console2/dev-server.ts 4020
```

Enter the address in the app's connect screen, or launch a debug build with
`SENESCHAL_SERVER=http://127.0.0.1:4031`. The integration tests against a real server are opt-in:

```bash
cd apps/apple/Packages/SeneschalCore && SENESCHAL_TEST_SERVER=http://127.0.0.1:4020 swift test
```

## Screenshots

`scripts/mac-screenshot.sh <out.png> [VAR=value ...]` launches the debug Mac app, captures its own
window and exits. The variables are listed in `macOS/DevelopmentHooks.swift` (debug builds only).
