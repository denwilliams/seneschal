#!/bin/bash
# Archive the companion apps and upload them to App Store Connect (TestFlight).
#   scripts/testflight.sh [ios|mac|all] [--no-upload]
#
# Needs APPLE_TEAM_ID, ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_PATH, from the environment (CI) or
# from Config/testflight.local.env (see the .example file). --no-upload stops after the archive
# and needs none of them.
#
# No certificate is installed or created on the build machine. The archive is made without a
# team (the Mac app ad hoc, so its sandbox entitlements are kept), and the export step re-signs
# it with the team's cloud-managed distribution certificate, which the API key lets Xcode use.
set -euo pipefail
cd "$(dirname "$0")/.."

what=all; upload=1
for arg in "$@"; do
  case "$arg" in
    ios|mac|all) what="$arg" ;;
    --no-upload) upload=0 ;;
    *) echo "usage: $0 [ios|mac|all] [--no-upload]" >&2; exit 2 ;;
  esac
done

if [ "$upload" = 1 ]; then
  if [ -z "${ASC_KEY_ID:-}" ] && [ -f Config/testflight.local.env ]; then
    set -a; . Config/testflight.local.env; set +a
  fi
  for name in APPLE_TEAM_ID ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_PATH; do
    [ -n "${!name:-}" ] || { echo "$name is not set (see Config/testflight.local.env.example)." >&2; exit 1; }
  done
  [ -f "$ASC_KEY_PATH" ] || { echo "No API key file at ASC_KEY_PATH." >&2; exit 1; }
fi

# One build number for both platforms, always increasing: the UTC minute of the build.
build="${BUILD_NUMBER:-$(date -u +%Y%m%d%H%M)}"
out="build/testflight/$build"
mkdir -p "$out"
xcodegen generate --quiet

if [ "$upload" = 1 ]; then
  options="$out/ExportOptions.plist"
  plutil -create xml1 "$options"
  plutil -insert method -string app-store-connect "$options"
  plutil -insert destination -string upload "$options"
  plutil -insert signingStyle -string automatic "$options"
  plutil -insert teamID -string "$APPLE_TEAM_ID" "$options"
  plutil -insert manageAppVersionAndBuildNumber -bool NO "$options"
fi

run() { # log, command...
  local log="$1"; shift
  "$@" > "$log" 2>&1 || { tail -80 "$log" >&2; exit 1; }
}

ship() { # name scheme destination signing-overrides...
  local name="$1" scheme="$2" destination="$3"; shift 3
  local archive="$out/$name.xcarchive"
  echo "== Archiving $name (build $build)"
  run "$out/$name-archive.log" xcodebuild archive -project Seneschal.xcodeproj -scheme "$scheme" \
    -configuration Release -destination "$destination" -archivePath "$archive" \
    -derivedDataPath build CURRENT_PROJECT_VERSION="$build" "$@"
  [ "$upload" = 1 ] || { echo "   archived: $archive"; return 0; }
  echo "== Signing and uploading $name"
  run "$out/$name-export.log" xcodebuild -exportArchive -archivePath "$archive" \
    -exportOptionsPlist "$options" -exportPath "$out/$name-export" -allowProvisioningUpdates \
    -authenticationKeyPath "$ASC_KEY_PATH" -authenticationKeyID "$ASC_KEY_ID" \
    -authenticationKeyIssuerID "$ASC_ISSUER_ID"
  echo "   uploaded. Processing takes a few minutes before the build shows in TestFlight."
}

ios() { ship ios SeneschalPhone 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO; }
mac() { ship mac SeneschalMac 'generic/platform=macOS' CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=; }

case "$what" in
  ios) ios ;;
  mac) mac ;;
  all) ios; mac ;;
esac
