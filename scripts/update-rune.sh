#!/usr/bin/env bash
# Moves ../rune-upstream (the build-only Rune checkout used by web/build.sh) to another Rune
# revision and re-applies web/rune-mobile.patch.
#
#   scripts/update-rune.sh              # latest tag of ../rune-upstream's origin
#   scripts/update-rune.sh <rev>        # tag, branch (origin/main) or commit
#   DRY_RUN=1 scripts/update-rune.sh    # show what would happen, change nothing
#
# Only touches ../rune-upstream (git) and the RUNE_REV line of web/build.sh. It never builds,
# installs or modifies the desktop Rune installation (no cargo install, no ~/.local, no
# ~/.config, no package manager). The previous working tree (mobile patch included) is kept in
# a git stash in ../rune-upstream for rollback.
set -euo pipefail
cd "$(dirname "$0")/.."
project=$PWD
UP=$(realpath ../rune-upstream)
PATCH=$project/web/rune-mobile.patch
BUILD=$project/web/build.sh

fail() { echo "error: $*" >&2; exit 1; }
[ -d "$UP/.git" ] || fail "$UP is not a git checkout"
[ -f "$PATCH" ] || fail "missing $PATCH"
current_expected=$(sed -n 's/^RUNE_REV=\([0-9a-f]\{40\}\)$/\1/p' "$BUILD")
[ -n "$current_expected" ] || fail "RUNE_REV=<40-hex> line not found in web/build.sh"

git -C "$UP" fetch --tags --prune origin
target=${1:-$(git -C "$UP" for-each-ref --sort=-creatordate --count=1 --format='%(refname:short)' refs/tags)}
[ -n "$target" ] || fail "no tag found; pass a revision explicitly"
new=$(git -C "$UP" rev-parse --verify "$target^{commit}") || fail "unknown revision: $target"
old=$(git -C "$UP" rev-parse HEAD)

echo "rune-upstream : $UP"
echo "current HEAD  : $old (web/build.sh expects $current_expected)"
echo "target        : $target -> $new"
if [ "${DRY_RUN:-0}" = 1 ]; then
    git -C "$UP" log --oneline "$old..$new" | head -20
    echo "(dry run, nothing changed)"; exit 0
fi

# Park the current state (mobile patch + anything else) in a recoverable stash.
stash_msg="update-rune: before $new ($(date +%Y%m%dT%H%M%S))"
if [ -n "$(git -C "$UP" status --porcelain)" ]; then
    git -C "$UP" stash push --include-untracked -m "$stash_msg" >/dev/null
    echo "saved previous working tree: git -C $UP stash list  ('$stash_msg')"
fi
git -C "$UP" checkout --quiet --detach "$new"

if git -C "$UP" apply --3way --whitespace=nowarn "$PATCH"; then
    conflicts=""
else
    conflicts=$(git -C "$UP" diff --name-only --diff-filter=U)
fi
if [ -n "$conflicts" ] || [ -n "$(git -C "$UP" ls-files -u)" ]; then
    echo >&2
    echo "CONFLICTS while applying web/rune-mobile.patch on $new:" >&2
    git -C "$UP" diff --name-only --diff-filter=U | sed 's/^/  - /' >&2
    cat >&2 <<EOF

web/build.sh was NOT updated. Either:
  * resolve the <<<<<<< markers in $UP, then: git -C $UP reset -q   (unstage)
    regenerate the patch:  git -C $UP diff > $PATCH
    and re-run:            scripts/update-rune.sh $new
  * or roll back:          git -C $UP checkout -f --detach $old && git -C $UP stash pop
EOF
    exit 1
fi
if ! git -C "$UP" diff --quiet --cached; then git -C "$UP" reset -q; fi  # 3way may stage; keep it a worktree diff

sed -i "s/^RUNE_REV=[0-9a-f]\{40\}$/RUNE_REV=$new/" "$BUILD"
echo
echo "OK: mobile patch applied on $new; web/build.sh RUNE_REV updated ($current_expected -> $new)."
echo "Refresh the patch if it applied with offsets/3-way: git -C $UP diff > web/rune-mobile.patch"
cat <<EOF
Next (manual):
  1. check web/build.sh pins still match upstream (wasm-bindgen version, RUSTUP_TOOLCHAIN,
     prepare-web.sh artifact / scripts/web-*.mjs);
  2. rebuild:  ANDROID_HOME=... web/build.sh   (RELEASE=1 for a release APK);
  3. test on device (pairing, session, quotas panel, notifications) before shipping.
EOF
