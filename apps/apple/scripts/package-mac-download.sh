#!/bin/bash
# Package an Xcode-built Release app, then validate the actual archived payload.
set -euo pipefail

[[ $# == 3 && "$1" == */Seneschal.app && -d "$1" && -f "$2/LICENSE" ]] || {
  echo 'Usage: package-mac-download.sh <path/to/Seneschal.app> <FluidAudio-checkout> <new-output-directory>' >&2
  exit 2
}
built_app=$1
fluid_audio=$2
out=$3
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
archive=Seneschal-macOS-arm64.zip

fail() { echo "$*" >&2; exit 1; }
plist_value() { /usr/libexec/PlistBuddy -c "Print :$2" "$1"; }

# Fail closed if the checkout used for the build is not the one reviewed for
# the resource exclusion and the notices below. Review those before changing
# this revision together with the pin in project.yml.
reviewed_fluid_audio_revision=84f3724aa6fd7b53cb90360270acdf0276665fb4
[[ -e "$fluid_audio/.git" ]] || fail 'Expected an Xcode FluidAudio Git checkout'
fluid_audio_revision=$(git -C "$fluid_audio" rev-parse --verify HEAD)
[[ "$fluid_audio_revision" == "$reviewed_fluid_audio_revision" ]] ||
  fail "Unreviewed FluidAudio revision: $fluid_audio_revision (expected $reviewed_fluid_audio_revision)"

mkdir "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Make changes only in a staging copy. FluidAudio describes its LuxTTS lexicon
# as separately licensed and says clients that do not use LuxTTS can omit it.
# Seneschal uses FluidAudio for recognition and macOS synthesis for playback.
app="$work/staged/Seneschal.app"
ditto "$built_app" "$app"
resources="$app/Contents/Resources"
lux_bundle="$resources/FluidAudio_LuxTtsG2pResources.bundle"
if [[ -d "$lux_bundle" ]]; then rm -r "$lux_bundle"; fi

licenses="$resources/Licenses"
mkdir -p "$licenses/FluidAudio"
cp "$(git rev-parse --show-toplevel)/LICENSE" "$licenses/Seneschal-LICENSE"
cp "$fluid_audio/LICENSE" "$licenses/FluidAudio/"
ditto "$fluid_audio/ThirdPartyLicenses" "$licenses/FluidAudio/ThirdPartyLicenses"
# The linked xcframework has no notices of its own. These come from upstream
# FluidInference/text-processing-rs v0.3.4 (2e0856474b82fd0a8b6f8d1820639b999331c7fe).
# Review these notices and the resource exclusion when upgrading FluidAudio.
ditto "$script_dir/notices/NemoTextProcessing" "$licenses/NemoTextProcessing"
# Reseal the outer app after staging; never recursively replace nested signatures.
codesign --force --sign - --timestamp=none --generate-entitlement-der \
  --preserve-metadata=identifier,entitlements,flags,runtime "$app"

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
[[ -z $(find "$app" \( -name 'luxtts_en_us_lexicon.tsv.zz' -o -name 'luxtts_en_us_g2p_aux.json' \) -print) ]] || fail 'Found unused LuxTTS lexicon resources'
[[ -s "$app/Contents/Resources/Licenses/Seneschal-LICENSE" &&
   -s "$app/Contents/Resources/Licenses/FluidAudio/LICENSE" &&
   -s "$app/Contents/Resources/Licenses/NemoTextProcessing/NOTICE" ]] || fail 'Missing distribution notices'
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
  printf 'FluidAudio revision: %s\n' "$fluid_audio_revision"
  printf 'Signing: ad hoc (not Apple-notarized)\nLaunch smoke test: %s\n' "$smoke"
  xcodebuild -version
  xcodegen --version
  sw_vers
} | tee "$out/build-info.txt"
