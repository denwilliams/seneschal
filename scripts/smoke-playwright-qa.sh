#!/bin/sh
# Run inside the final harness image as the node user, with --network none.
set -eu
app=${1:-/app}
config="$app/.playwright/cli.config.json"
test ! -w "$config"
node "$app/scripts/check-playwright-chromium.mjs" harness
selected=$(node -p 'require(process.argv[1]).browser.launchOptions.executablePath' "$config")

scratch=$(mktemp -d)
export HOME="$scratch/home" PWTEST_CLI_GLOBAL_CONFIG="$app" NO_UPDATE_NOTIFIER=1
workspace="$scratch/workspace"
mkdir -p "$HOME/.playwright" "$workspace/.playwright"
cd "$workspace"
qa() {
  "$app/node_modules/.bin/playwright-cli" -s=harness-qa "$@"
}
trap 'qa close >/dev/null 2>&1 || :; rm -rf "$scratch"' EXIT

# A home browser default not present in the image file would survive a merge.
# If this context option leaks in, the local fixture cannot render its heading.
printf '%s\n' '{"browser":{"contextOptions":{"javaScriptEnabled":false}}}' > "$HOME/.playwright/cli.config.json"
# The explicit image config must also win over automatic workspace selection.
printf '%s\n' '{"browser":{"launchOptions":{"executablePath":"/nonexistent-workspace-browser"}}}' > .playwright/cli.config.json
qa open "--config=$config" 'data:text/html,%3Ctitle%3ELocal%20QA%20smoke%3C/title%3E%3Ch1%3E%3C/h1%3E%3Cscript%3Edocument.querySelector%28%27h1%27%29.textContent%3D%27Patched%20browser%20fixture%27%3C/script%3E'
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
