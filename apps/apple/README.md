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

## Download the Mac preview

The [GitHub Releases tab](https://github.com/denwilliams/seneschal/releases)
lists **Mac preview · Apple Silicon** prereleases for **Apple silicon (`arm64`),
macOS 14.0 or later**. Choose the Mac preview with the highest build number,
not the repository's “Latest” stable release or GitHub's automatically generated
source archive.

1. Under the same preview's **Assets**, download `Seneschal-macOS-arm64.zip`,
   `SHA256SUMS.txt` and `build-info.txt` into one directory. The app ZIP is a
   direct download; there is no outer Actions archive.
2. Review `build-info.txt` for the source commit, workflow run, configuration,
   architecture, minimum macOS, toolchain, FluidAudio revision and launch-check
   result. In that directory, run `shasum -a 256 -c SHA256SUMS.txt` and check that
   it reports `OK`. The checksum checks integrity; it does not authenticate the
   publisher. Verify the release and linked run are in this repository and built
   from the expected `main` commit.
3. Double-click `Seneschal-macOS-arm64.zip` in Finder (or use
   `ditto -x -k Seneschal-macOS-arm64.zip .`), then copy the entire `Seneschal.app`
   to Applications. `codesign --verify --deep --strict --verbose=2 /Applications/Seneschal.app`
   checks the app signature and sealed bundle; it does not establish Gatekeeper trust.
4. Open the app and enter the web console URL for your harness. If prompted, sign
   in through Cloudflare Access as you would for the web console. There is no
   bundled harness address or credential. See [Signing in](#signing-in) for sending
   requirements. The first use of dictation still downloads the on-device model;
   see [Voice input](#voice-input). The app bundles license notices but omits
   FluidAudio's unused LuxTTS dictionary; neither dictation nor macOS spoken
   replies use it.

This build is **ad-hoc-signed and not Apple-notarized**. Ad-hoc signing seals the
bundle but does not identify a developer. Developer ID signing uses an
Apple-issued certificate to identify the publisher; notarization is a separate
Apple service that checks a submitted build. Neither is used here.

A browser download can be quarantined and blocked by Gatekeeper. If macOS says
it cannot verify the developer or check the app for malicious software, first
verify you have the expected GitHub prerelease and that the checksum and signature
above pass. If you choose to trust this specific copy, attempt to open it once,
then follow Apple's [per-app override instructions](https://support.apple.com/en-us/102445):
**System Settings → Privacy & Security → Open Anyway**, then confirm the prompt
if offered. This exception may be blocked by device policy. Do not override a
malware or damaged-app alert, disable Gatekeeper, or strip quarantine. A verified
copy does not need local re-signing. If verification fails, download it again or
build it yourself from the reviewed source; re-signing a failed download would
not establish its integrity or origin.

### How previews are updated

The [Native companion workflow](https://github.com/denwilliams/seneschal/actions/workflows/native-companion.yml)
validates the packaged app on GitHub's Apple silicon `macos-15` runner with Xcode
16.4. It verifies the binary's macOS 14 minimum, but the CI launch check runs on
the runner OS, not on macOS 14. A preview can publish after a successful push
build on `main` that changes `.node-version`, `apps/apple/` or the native
workflow. A repository writer can also select `main` under **Actions → Native
companion → Run workflow** to build a new preview on demand. Pull requests and
other refs cannot publish.

Each publication uses its own `mac-preview-<run number>.<attempt>` tag at the
built commit. These tags are reserved for the workflow. The three assets are
uploaded before the prerelease appears;
previous previews and stable releases are not changed. Rerunning a failed build
or publication can recover it, but a run that already published or was passed
by a newer preview will not publish again. There are no automatic app updates;
download and verify a new ZIP when you want to update. The existing 14-day
main-branch Actions artifact remains available for troubleshooting. Do not
install `UNSUPPORTED-PR-*` inspection artifacts or `native-workflows` test outputs.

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

Builds are signed ad hoc for local use unless you add a team. To sign with your own team, copy
`Config/Signing.local.xcconfig.example` to `Config/Signing.local.xcconfig` (ignored by git) and put
your team ID in it. Both apps use one bundle ID, `dev.denw.seneschal`, so they share one App
Store Connect record.

## TestFlight

`.github/workflows/testflight.yml` archives both apps and uploads them to App Store Connect when a
push to `main` changes the app sources, or when run by hand from the Actions tab. It never runs for
pull requests. It needs four repository secrets:

| Secret | Value |
| --- | --- |
| `APPLE_TEAM_ID` | The ten character team ID (developer.apple.com, Membership details). |
| `ASC_KEY_ID` | Key ID of an App Store Connect API key with the Admin role. |
| `ASC_ISSUER_ID` | Issuer ID shown above the key list. |
| `ASC_KEY_P8` | The whole contents of the downloaded `AuthKey_<id>.p8` file. |

Before the first run, register the bundle ID and create the app record (iOS and macOS) in App Store
Connect. No certificate or profile is stored anywhere: the archive is made without a team and the
export step signs it with the team's cloud-managed distribution certificate. The build number is the
UTC minute of the build; the version comes from `MARKETING_VERSION` in `project.yml`.

The same script runs from a Mac: fill in `Config/testflight.local.env` from its example, then

```bash
scripts/testflight.sh all        # or ios, mac; add --no-upload to stop after the archive
```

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
