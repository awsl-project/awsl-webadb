#!/usr/bin/env bash
set -euo pipefail

formula=Formula/awsl-webadb.rb
case "$GITHUB_EVENT_NAME" in
  pull_request) base="$PR_BASE_SHA" ;;
  push) base="$PUSH_BEFORE_SHA" ;;
  workflow_dispatch)
    if [[ "$GITHUB_REF" != refs/heads/* || "$GITHUB_REF" == "refs/heads/$DEFAULT_BRANCH" ]]; then
      exit 0
    fi
    base=$(git merge-base HEAD "refs/remotes/origin/$DEFAULT_BRANCH")
    ;;
  *) exit 0 ;;
esac
if [[ -z "$base" || "$base" =~ ^0+$ ]]; then exit 0; fi

# PR jobs check out the merge commit; compare its tree to the target branch.
paths=$(git diff --no-renames --name-only "$base" HEAD --)
if [[ "$paths" != "$formula" ]]; then exit 0; fi

mode=$(git ls-tree HEAD -- "$formula" | cut -d' ' -f1)
[[ "$mode" == 100644 ]] || { echo "::error::Expected a regular Formula file"; exit 1; }
tag=$(node -p '"v" + require("./package.json").version')
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "::error::Invalid release version"; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
gh release download "$tag" --repo "$GITHUB_REPOSITORY" --pattern SHA256SUMS --dir "$work"
node scripts/homebrew-formula.mjs "$tag" "$work/SHA256SUMS" > "$work/expected.rb"
cmp "$work/expected.rb" "$formula" || { echo "::error::Formula differs from the published release"; exit 1; }
ruby -c "$formula"
echo 'formula_only=true' >> "$GITHUB_OUTPUT"
