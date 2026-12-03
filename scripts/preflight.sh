#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2025-2026 SecPal Contributors
# SPDX-License-Identifier: MIT

set -euo pipefail

ROOT_DIR="$(git rev-parse --show-toplevel)"
cd "$ROOT_DIR"

# Check if pushing from a protected branch
# NOTE: Keep this list in sync with .pre-commit-config.yaml (no-commit-to-branch hook)
get_current_branch() {
  git symbolic-ref --short HEAD 2>/dev/null || echo "detached"
}
PROTECTED_BRANCHES=("main" "master" "production")

for branch in "${PROTECTED_BRANCHES[@]}"; do
  if [ "$(get_current_branch)" = "$branch" ]; then
    echo ""
    echo "❌ BLOCKED: Direct push from protected branch '$branch' is not allowed!"
    echo ""
    echo "Protected branches should only be updated via pull requests."
    echo "Please create a feature branch and submit a PR instead:"
    echo ""
    echo "  git checkout -b feat/your-feature-name"
    echo "  git commit -am 'Your changes'"
    echo "  git push -u origin feat/your-feature-name"
    echo ""
    exit 1
  fi
done

BASE="$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD || true)"
BASE="${BASE#origin/}"
BASE="${BASE:-main}"

echo "Using base branch: $BASE"

# Refresh the default branch for the .gitattributes history check.
timeout 30 git fetch origin "$BASE" 2>/dev/null || true

if ! git rev-parse -q --verify "origin/$BASE" >/dev/null 2>&1; then
  echo "Warning: Cannot verify base branch origin/$BASE - skipping .gitattributes symlink check." >&2
  echo "Tip: Run 'git fetch origin $BASE' to enable this check." >&2
else
  MERGE_BASE=$(git merge-base "origin/$BASE" HEAD 2>/dev/null || true)

  if [ -z "$MERGE_BASE" ]; then
    echo "Warning: Cannot determine merge base with origin/$BASE - skipping .gitattributes symlink check." >&2
  else
    GITATTRIBUTES_SYMLINK_COMMITS=""

    while IFS= read -r commit; do
      mode=$(git ls-tree "$commit" .gitattributes | awk '{print $1}')

      if [ "$mode" = "120000" ]; then
        GITATTRIBUTES_SYMLINK_COMMITS="${GITATTRIBUTES_SYMLINK_COMMITS}${commit}\n"
      fi
    done < <(git rev-list --reverse "$MERGE_BASE"..HEAD)

    if [ -n "$GITATTRIBUTES_SYMLINK_COMMITS" ]; then
      echo "" >&2
      echo "❌ BLOCKED: .gitattributes must never be committed as a symlink." >&2
      echo "The following commit(s) in this branch contain a symlinked .gitattributes:" >&2
      printf '%b' "$GITATTRIBUTES_SYMLINK_COMMITS" >&2
      echo "Replace the symlink with a real file copy before pushing." >&2
      exit 1
    fi
  fi
fi

bash scripts/check-domains.sh
npm ci
npm run validate
./node_modules/.bin/markdownlint --config .markdownlint.json --dot '**/*.md' \
  --ignore node_modules --ignore vendor --ignore storage --ignore build --ignore .git
if command -v reuse >/dev/null 2>&1; then
  reuse lint
fi

echo "Contracts preflight passed."
