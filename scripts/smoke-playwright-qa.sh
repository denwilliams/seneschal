#!/bin/sh
# Run inside the final harness image as the node user, with --network none.
set -eu
app=${1:-/app}
config="$app/.playwright/cli.config.json"
test ! -w "$config"
node "$app/scripts/check-playwright-chromium.mjs" harness
selected=$(node -p 'require(process.argv[1]).browser.launchOptions.executablePath' "$config")

scratch=$(mktemp -d)
export HOME="$scratch" NO_UPDATE_NOTIFIER=1
cd "$scratch"
qa() {
  "$app/node_modules/.bin/playwright-cli" -s=harness-qa "$@"
}
trap 'qa close >/dev/null 2>&1 || :; rm -rf "$scratch"' EXIT

# The explicit image config must win even in a workspace with its own config.
mkdir .playwright
printf '%s\n' '{"browser":{"launchOptions":{"executablePath":"/nonexistent-workspace-browser"}}}' > .playwright/cli.config.json
qa open "--config=$config" 'data:text/html,%3Ctitle%3ELocal%20QA%20smoke%3C/title%3E%3Ch1%3EPatched%20browser%20fixture%3C/h1%3E'
snapshot=$(qa snapshot)
if ! printf '%s\n' "$snapshot" | grep -F 'heading "Patched browser fixture"'; then
  echo 'QA CLI did not render the local fixture' >&2
  exit 1
fi

# Confirm the CLI session actually launched the executable we version-checked.
for exe in /proc/[0-9]*/exe; do
  if [ "$(readlink "$exe" 2>/dev/null || :)" = "$selected" ]; then
    echo "QA CLI is using $selected"
    exit 0
  fi
done
echo "QA CLI did not launch $selected" >&2
exit 1
