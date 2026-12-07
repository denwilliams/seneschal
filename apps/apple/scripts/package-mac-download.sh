#!/bin/bash
# Package an Xcode-built Release app, then validate the actual archived payload.
set -euo pipefail

[[ $# == 2 && "$1" == */Seneschal.app && -d "$1" ]] || {
  echo 'Usage: package-mac-download.sh <path/to/Seneschal.app> <new-output-directory>' >&2
  exit 2
}
app=$1
out=$2
archive=Seneschal-macOS-arm64.zip
mkdir "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() { echo "$*" >&2; exit 1; }
plist_value() { /usr/libexec/PlistBuddy -c "Print :$2" "$1"; }

ditto -c -k --sequesterRsrc --keepParent "$app" "$out/$archive"
(cd "$out" && shasum -a 256 "$archive" > SHA256SUMS.txt && shasum -a 256 -c SHA256SUMS.txt)
ditto -x -k "$out/$archive" "$work/extracted"

app="$work/extracted/Seneschal.app"
plist="$app/Contents/Info.plist"
binary="$app/Contents/MacOS/Seneschal"
[[ -f "$plist" && -x "$binary" ]] || fail 'Missing app Info.plist or executable'
[[ $(plist_value "$plist" CFBundleIdentifier) == dev.seneschal.companion.mac &&
   $(plist_value "$plist" CFBundlePackageType) == APPL &&
   $(plist_value "$plist" CFBundleExecutable) == Seneschal ]] || fail 'Unexpected app identity'
[[ -n $(plist_value "$plist" NSMicrophoneUsageDescription) &&
   $(plist_value "$plist" NSAppTransportSecurity:NSAllowsLocalNetworking) == true ]] || fail 'Missing microphone or local-network settings'
arch=$(lipo -archs "$binary")
minimum=$(plist_value "$plist" LSMinimumSystemVersion)
[[ "$arch" == arm64 && "$minimum" == 14.0 &&
   $(xcrun vtool -show-build "$binary" | awk '$1 == "minos" {print $2}') == "$minimum" ]] || fail 'Unexpected architecture or minimum macOS version'

codesign --verify --deep --strict --verbose=2 "$app"
codesign -dv --verbose=4 "$app" 2> "$work/signature.txt"
grep -Fxq 'Signature=adhoc' "$work/signature.txt" || fail 'Expected an ad-hoc signature'
grep -Eq '^CodeDirectory .*flags=.*\(.*runtime' "$work/signature.txt" || fail 'Expected hardened runtime'
codesign -d --entitlements - --xml "$app" > "$work/entitlements.plist"
for entitlement in app-sandbox device.audio-input network.client; do
  [[ $(plist_value "$work/entitlements.plist" "com.apple.security.$entitlement") == true ]] || fail "Missing entitlement: $entitlement"
done
[[ $(plist_value "$work/entitlements.plist" com.apple.security.get-task-allow 2>/dev/null || true) != true ]] || fail 'Debug entitlement enabled'

[[ -z $(find "$app" \( -name '*.debug.dylib' -o -name '*.xctest' -o -name MockHarness -o -name Fixtures \) -print) ]] || fail 'Found a Debug, test or mock payload'
strings -a "$binary" > "$work/strings.txt"
if grep -Eq 'SENESCHAL_(SERVER|TEST_SERVER|APPEARANCE|OPEN_[A-Z_]+|PANE|SEND|DICTATE_[A-Z_]+|SCREENSHOT[A-Z_]*)|http://127\.0\.0\.1:4031' "$work/strings.txt"; then
  fail 'Found a development hook or synthetic endpoint in the Release executable'
fi
echo 'Verified archived bundle, ad-hoc hardened signature, entitlements and Release payload.'

# Smoke-test the packaged executable on a fresh runner, with no harness or TCC
# prompts. This detects immediate startup failures, not UI or Gatekeeper behavior.
smoke='skipped (no GUI login session)'
if [[ $(stat -f %u /dev/console) == "$(id -u)" ]]; then
  "$binary" > "$work/launch.log" 2>&1 &
  pid=$!
  sleep 5
  if ! kill "$pid" 2>/dev/null; then
    head -n 50 "$work/launch.log" >&2
    fail 'Archived Release app exited during startup'
  fi
  wait "$pid" || true
  smoke='passed (archived executable stayed up for 5 seconds)'
else
  echo '::notice::Release launch smoke test skipped: no GUI login session.'
fi

{
  printf 'Source commit: %s\nConfiguration: Release\nArchitecture: %s\nMinimum macOS: %s\n' "$(git rev-parse HEAD)" "$arch" "$minimum"
  printf 'Signing: ad hoc (not Apple-notarized)\nLaunch smoke test: %s\n' "$smoke"
  xcodebuild -version
  xcodegen --version
  sw_vers
} | tee "$out/build-info.txt"
