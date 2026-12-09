#!/bin/bash
# Called only by the serialized native-companion publish job, after packaging.
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
skip() { echo "::notice::$*"; exit 0; }

[[ ${GITHUB_REF:-} == refs/heads/main &&
   ( ${GITHUB_EVENT_NAME:-} == push || ${GITHUB_EVENT_NAME:-} == workflow_dispatch ) ]] ||
  fail 'Mac preview publication requires a push or manual run on main'
[[ $# == 1 && ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ &&
   ${GITHUB_RUN_NUMBER:-} =~ ^[1-9][0-9]*$ && ${GITHUB_RUN_ATTEMPT:-} =~ ^[1-9][0-9]*$ &&
   ${GITHUB_RUN_ID:-} =~ ^[1-9][0-9]*$ ]] || fail 'Missing or invalid build provenance'

cd "$1"
archive=Seneschal-macOS-arm64.zip
for file in "$archive" SHA256SUMS.txt build-info.txt; do
  [[ -f "$file" && -s "$file" && ! -L "$file" ]] || fail "Missing or invalid asset: $file"
done
[[ $(sha256sum "$archive") == "$(<SHA256SUMS.txt)" ]] || fail 'Archive checksum mismatch'

repo=$GITHUB_REPOSITORY
source_url="$GITHUB_SERVER_URL/$repo/commit/$GITHUB_SHA"
run_url="$GITHUB_SERVER_URL/$repo/actions/runs/$GITHUB_RUN_ID"
grep -Fxq "Source commit: $GITHUB_SHA" build-info.txt &&
  grep -Fxq "Source: $source_url" build-info.txt &&
  grep -Fxq "Workflow run: $run_url" build-info.txt || fail 'Artifact does not identify this commit and run'

tag="mac-preview-$GITHUB_RUN_NUMBER.$GITHUB_RUN_ATTEMPT"
api="repos/$repo"
# Only completed prereleases in this reserved namespace participate in ordering.
# Paginate in case other releases or failed drafts appear before the last preview.
previous=$(gh api --paginate "$api/releases?per_page=100" | jq -sr '
  [ .[][] | select(.prerelease and (.draft | not)) | .tag_name
    | capture("^mac-preview-(?<run>[1-9][0-9]*)\\.(?<attempt>[1-9][0-9]*)$")
    | {run: (.run | tonumber), attempt: (.attempt | tonumber)} ]
  | max_by([.run, .attempt]) // empty | "mac-preview-\(.run).\(.attempt)"
')
if [[ -n "$previous" ]]; then
  previous_run=${previous#mac-preview-}
  if (( ${previous_run%%.*} >= GITHUB_RUN_NUMBER )); then
    skip "$previous is already published for this run or a newer run"
  fi
fi

# A newer run number must not roll the preview back to an older or unrelated
# commit. Also refuse to publish a commit that is no longer in main's history.
require_ancestor() {
  local base=$1 head=$2 status
  status=$(gh api "$api/compare/$base...$head" --jq .status)
  case "$status" in
    ahead|identical) ;;
    behind|diverged) skip "$base is not an ancestor of $head; leaving existing previews unchanged" ;;
    *) fail "Unexpected comparison status for $base...$head: $status" ;;
  esac
}
[[ -z "$previous" ]] || require_ancestor "$previous" "$GITHUB_SHA"
require_ancestor "$GITHUB_SHA" main

# gh would otherwise reuse a pre-existing tag even with --target. Never adopt
# one: only this invocation may create the tag for its own preview.
existing=$(gh api "$api/git/matching-refs/tags/$tag" --jq "any(.[]; .ref == \"refs/tags/$tag\")")
[[ "$existing" == false ]] || fail "Cannot use existing tag $tag"

notes="Apple Silicon (arm64), macOS 14 or later. Ad-hoc signed and not Apple-notarized.

Download **$archive** directly from Assets, alongside **SHA256SUMS.txt** and **build-info.txt**. Follow the [checksum, installation and Gatekeeper guidance]($GITHUB_SERVER_URL/$repo/blob/$GITHUB_SHA/apps/apple/README.md#download-the-mac-preview).

Built from [source commit \`$GITHUB_SHA\`]($source_url) by [Native companion run $GITHUB_RUN_NUMBER]($run_url)."

# With assets, gh creates a draft, uploads all files, then makes it public. No
# existing published release or asset is edited, even if this upload fails.
gh release create "$tag" "$archive" SHA256SUMS.txt build-info.txt \
  --repo "$repo" --target "$GITHUB_SHA" --title "Mac preview · Apple Silicon · build $GITHUB_RUN_NUMBER" \
  --prerelease --latest=false --notes "$notes"
