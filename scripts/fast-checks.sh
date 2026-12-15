#!/usr/bin/env bash
# Runs the fast checks used by the fast-checks pull_request workflow.
# Set BASE_REF to also check committed changes, e.g. BASE_REF=origin/dev scripts/fast-checks.sh
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

echo "==> bun test"
bun test

echo "==> shell syntax"
mapfile -d '' tracked < <(git ls-files -z)
checked=0
for file in "${tracked[@]}"; do
  shell_script=0
  case "$file" in
    *.sh|*.bash) shell_script=1 ;;
    *)
      if IFS= read -r first_line < "$file" &&
        [[ "$first_line" == '#!'* && "$first_line" =~ (bash|sh)([[:space:]]|$) ]]; then
        shell_script=1
      fi
      ;;
  esac
  if (( shell_script )); then
    bash -n "$file"
    echo "bash -n $file"
    checked=$((checked + 1))
  fi
done
(( checked > 0 )) || { echo "error: no tracked shell scripts found" >&2; exit 1; }

echo "==> embedded credential tests"
bash embedded/test.sh

echo "==> whitespace"
if [[ -n "${BASE_REF:-}" ]]; then
  git diff --check "$BASE_REF"...HEAD
  echo "git diff --check $BASE_REF...HEAD"
fi
git diff --check HEAD
echo "git diff --check HEAD"

echo "==> Rune patch checks"
bash scripts/check-rune-patches.sh
