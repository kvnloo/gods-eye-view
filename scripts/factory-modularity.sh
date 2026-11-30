#!/usr/bin/env bash
# Run only in a disposable, credential-free Linux CI worker with full Git history.
set -euo pipefail
base=${1:?expected base SHA}
head=${2:?expected head SHA}
[[ $base =~ ^[0-9a-f]{40}$ && $head =~ ^[0-9a-f]{40}$ ]]
mode=${3:---build}
[[ $mode == --build || $mode == --paths-only ]]
merge_base=$(git merge-base "$base" "$head")
# Handwritten integration surfaces from the 90-day churn audit. Generated locale
# catalogs and the boundary allowlist are deliberately not counted.
hot=(package.json src/ui/applicationShell.js src/voice/gevActions.js src/render/cesium/draw.js src/data/dataCredits.js)
count=0
paths=$(mktemp)
git diff --no-renames --name-only -z "$merge_base" "$head" -- "${hot[@]}" > "$paths"
while IFS= read -r -d '' path; do
  printf 'Shared integration file: %s\n' "$path"
  count=$((count + 1))
done < "$paths"
printf 'Touched %d shared files (maximum 2).\n' "$count"
((count <= 2)) || exit 1
[[ $mode == --build ]] || exit 0
commits=$(git rev-list --reverse "$base..$head")
[[ -n $commits ]]
# Refuse mixed feature stacks: Git's diff from an ancestor can include work
# intentionally brought by earlier PRs, which must already be in the base.
[[ -z $(git rev-list --merges "$base..$head") ]] || { echo 'Feature commits must be linear' >&2; exit 1; }
export PUPPETEER_SKIP_DOWNLOAD=1
for commit in $commits; do
  tree=$(mktemp -d)
  git archive "$commit" | tar -xf - -C "$tree"
  printf 'Building feature commit %s\n' "$commit"
  (cd "$tree"; npm ci --no-audit --no-fund; npm run build)
done
