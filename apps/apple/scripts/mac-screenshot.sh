#!/bin/sh
# Launch the debug Mac app against a harness, capture its window, and copy the PNG out.
#   scripts/mac-screenshot.sh <out.png> [VAR=value ...]     e.g. SENESCHAL_APPEARANCE=dark SENESCHAL_OPEN_THREAD=<key>
# Build first: xcodebuild -project Seneschal.xcodeproj -scheme SeneschalMac -derivedDataPath build build
set -eu
cd "$(dirname "$0")/.."
out="$1"; shift
name="shot-$$.png"
written=$(env SENESCHAL_SERVER="${SENESCHAL_SERVER:-http://127.0.0.1:4031}" SENESCHAL_SCREENSHOT="$name" "$@" \
  build/Build/Products/Debug/Seneschal.app/Contents/MacOS/Seneschal 2>/dev/null | sed -n 's/^screenshot: //p')
[ -n "$written" ] || { echo "the app wrote no screenshot" >&2; exit 1; }
mv "$written" "$out"
echo "$out"
