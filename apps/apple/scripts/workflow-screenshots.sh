#!/bin/sh
# Actual Mac window captures; run the synthetic mock with --workflow-fixtures on port 4031 first.
set -eu
cd "$(dirname "$0")/.."
out="../../docs/screenshots/native-workflows"
mkdir -p "$out"
scripts/mac-screenshot.sh "$out/list.png" SENESCHAL_PANE=workflows SENESCHAL_APPEARANCE=light SENESCHAL_OPEN_PROJECT=C0SENESCHAL
scripts/mac-screenshot.sh "$out/factory.png" SENESCHAL_PANE=workflows SENESCHAL_APPEARANCE=light SENESCHAL_OPEN_RUN=frun_native_running SENESCHAL_OPEN_PROJECT=C0SENESCHAL
scripts/mac-screenshot.sh "$out/custom.png" SENESCHAL_PANE=workflows SENESCHAL_APPEARANCE=dark SENESCHAL_OPEN_RUN=workflow_native_waiting SENESCHAL_OPEN_PROJECT=C0SENESCHAL
