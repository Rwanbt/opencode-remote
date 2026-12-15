#!/usr/bin/env bash
# Verifies that both Rune patches apply and reverse-apply cleanly against their pinned revisions.
# Uses clean temporary shallow/filtered clones and never modifies local build checkouts.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

mobile_patch=web/rune-mobile.patch
engine_patch=web/rune-engine.patch
upstream_repo=${RUNE_UPSTREAM_REPO:-https://github.com/anomalyco/opencode-rune.git}

fail() { echo "error: $*" >&2; exit 1; }

[[ -f "$mobile_patch" ]] || fail "missing $mobile_patch"
[[ -f "$engine_patch" ]] || fail "missing $engine_patch"

rune_rev=$(sed -n 's/^RUNE_REV=\([0-9a-f]\{40\}\)$/\1/p' web/build.sh)
[[ -n "$rune_rev" ]] || fail "RUNE_REV=<40-hex> not found in web/build.sh"
[[ $(wc -l <<<"$rune_rev") -eq 1 ]] || fail "multiple RUNE_REV values in web/build.sh"

workdir=$(mktemp -d "${TMPDIR:-/tmp}/rune-patch-check.XXXXXX")
trap 'rm -rf "$workdir"' EXIT

patch_paths() {
  local patch=$1
  sed -nE 's|^diff --git a/.* b/(.*)$|\1|p' "$patch"
}

clone_pinned() {
  local dest=$1 repo=$2 rev=$3
  shift 3
  local -a paths=("$@")
  [[ ${#paths[@]} -gt 0 ]] || fail "no paths found in patch for $dest"

  git init -q "$dest"
  git -C "$dest" remote add origin "$repo"
  git -C "$dest" fetch --quiet --depth=1 --filter=blob:none origin "$rev"
  git -C "$dest" sparse-checkout init --no-cone
  git -C "$dest" sparse-checkout set --no-cone "${paths[@]}"
  git -C "$dest" checkout --quiet --detach FETCH_HEAD

  local actual
  actual=$(git -C "$dest" rev-parse HEAD)
  [[ "$actual" == "$rev" ]] || fail "expected $repo at $rev, got $actual"
}

verify_patch() {
  local repo=$1 patch=$2 label=$3
  git -C "$repo" apply --check "$root/$patch"
  git -C "$repo" apply "$root/$patch"
  git -C "$repo" apply --reverse --check "$root/$patch"
  git -C "$repo" apply --reverse "$root/$patch"
  [[ -z $(git -C "$repo" status --porcelain) ]] || fail "$label patch left changes after reverse-apply"
  echo "OK: $label applies and reverse-applies cleanly"
}

mapfile -t mobile_paths < <(patch_paths "$mobile_patch")
mobile_dir="$workdir/opencode-rune"
clone_pinned "$mobile_dir" "$upstream_repo" "$rune_rev" "${mobile_paths[@]}" Cargo.toml

rune_line=$(grep -m1 -E '^rune[[:space:]]*=[[:space:]]*\{' "$mobile_dir/Cargo.toml" || true)
[[ -n "$rune_line" ]] || fail "rune dependency not found in upstream Cargo.toml at $rune_rev"
engine_repo=$(sed -nE 's/.*git[[:space:]]*=[[:space:]]*"([^"]+)".*/\1/p' <<<"$rune_line")
engine_rev=$(sed -nE 's/.*rev[[:space:]]*=[[:space:]]*"([0-9a-f]{40})".*/\1/p' <<<"$rune_line")
[[ -n "$engine_repo" ]] || fail "rune dependency git URL not found in upstream Cargo.toml"
[[ -n "$engine_rev" ]] || fail "rune dependency 40-hex rev not found in upstream Cargo.toml"

verify_patch "$mobile_dir" "$mobile_patch" "rune-mobile.patch ($rune_rev)"

mapfile -t engine_paths < <(patch_paths "$engine_patch")
engine_dir="$workdir/rune"
clone_pinned "$engine_dir" "$engine_repo" "$engine_rev" "${engine_paths[@]}"
verify_patch "$engine_dir" "$engine_patch" "rune-engine.patch ($engine_rev)"
