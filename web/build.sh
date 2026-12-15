#!/usr/bin/env bash
# Builds the Rune web (wasm32) bundle and packages the APK (embedded/build.sh).
#   web/build.sh                 debug-ish dev build (opt-level 1, no debuginfo)
#   RELEASE=1 web/build.sh       release wasm (opt-level 3, no debuginfo, wasm-opt -Oz if present
#                                in builds/rune-dev/bin); embedded/build.sh then signs with the
#                                production keystore (see embedded/README.md "Release").
set -euo pipefail
# Expected ../rune-upstream revision; rewritten by scripts/update-rune.sh.
RUNE_REV=2f3114d433a17e55a5221431f8d2b3cc1d746713
RELEASE=${RELEASE:-0}
# Optimized wasm by default (debug wasm scrolls poorly on phones); WASM_PROFILE=debug for quick iteration.
WASM_PROFILE=${WASM_PROFILE:-release}
cd "$(dirname "$0")/.."
project=$PWD
R=$(realpath ../builds/rune-dev)
export PATH="$R/bin:$PATH" CARGO_HOME="$R/cargo" CARGO_TARGET_DIR="$R/web-target" XDG_CACHE_HOME="$R/cache"
export CARGO_BUILD_JOBS=5 CARGO_PROFILE_DEV_DEBUG=0 RUSTUP_TOOLCHAIN=1.99.1
export RUSTFLAGS='--cfg getrandom_backend="wasm_js" -C target-feature=+simd128 -C link-arg=-zstack-size=2097152'
export CARGO_PROFILE_DEV_OPT_LEVEL=1 CARGO_PROFILE_DEV_INCREMENTAL=false
bash prepare-web.sh
cd ../rune-upstream
[[ "$(git rev-parse HEAD)" == "$RUNE_REV" ]] || { echo "error: ../rune-upstream HEAD is not $RUNE_REV (run scripts/update-rune.sh)" >&2; exit 1; }
[[ "$(wasm-bindgen --version)" == "wasm-bindgen 0.2.129" ]]
# Rune's engine is a git dependency: patch this build's private cargo checkout (never the user's
# ~/.cargo nor the desktop app). Cargo treats git sources as immutable, so drop the patched crates by hand.
cargo fetch --locked --target wasm32-unknown-unknown
engine_rev=$(sed -nE 's/^rune = .*rev = "([0-9a-f]{7})[0-9a-f]*".*/\1/p' Cargo.toml)
engine=$(echo "$CARGO_HOME"/git/checkouts/rune-*/"$engine_rev")
[[ -d "$engine" ]] || { echo "error: Rune engine checkout $engine_rev not found" >&2; exit 1; }
previous="$CARGO_TARGET_DIR/rune-engine-$engine_rev.patch"
if ! git -C "$engine" apply --reverse --check "$project/web/rune-engine.patch" 2>/dev/null; then
  # Reverse only our own previous patch, preserving unrelated checkout edits.
  if [[ -f "$previous" ]] && git -C "$engine" apply --reverse --check "$previous" 2>/dev/null; then
    git -C "$engine" apply --reverse "$previous"
  fi
  git -C "$engine" apply "$project/web/rune-engine.patch"
fi
mkdir -p "$CARGO_TARGET_DIR"
cp "$project/web/rune-engine.patch" "$previous"
stamp="$CARGO_TARGET_DIR/rune-engine.sha256"
if ! sha256sum -c --status "$stamp" 2>/dev/null; then
  cargo clean -p rune-render -p rune --target wasm32-unknown-unknown
  cargo clean -p rune-render -p rune --release --target wasm32-unknown-unknown
fi
if [[ "$RELEASE" == 1 || "$WASM_PROFILE" == release ]]; then
  export CARGO_PROFILE_RELEASE_OPT_LEVEL=3 CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_PROFILE_RELEASE_STRIP=none
  export CARGO_PROFILE_RELEASE_LTO=thin CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 CARGO_PROFILE_RELEASE_INCREMENTAL=false
  cargo build --locked --release -p opencode-web --lib --target wasm32-unknown-unknown
  profile=release
else
  cargo build --locked -p opencode-web --lib --target wasm32-unknown-unknown
  profile=debug
fi
sha256sum "$project/web/rune-engine.patch" >"$stamp"
stage=$(mktemp -d "$R/remote-web.XXXXXX")
echo "Web staging directory: $stage"
cp -r "$R/web/." "$stage/"
rm -rf "$stage/snippets"
# Function names only serve profiling: KEEP_NAMES=1 keeps them, without recompiling anything.
names=(--remove-name-section)
[[ "${KEEP_NAMES:-0}" == 1 ]] && names=()
wasm-bindgen "${names[@]}" --target web --out-dir "$stage" --out-name app "$CARGO_TARGET_DIR/wasm32-unknown-unknown/$profile/opencode_web.wasm"
if [[ "$profile" == release ]]; then
  if [[ -x "$R/bin/wasm-opt" ]]; then
    "$R/bin/wasm-opt" -O3 --enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int \
      --enable-sign-ext --enable-mutable-globals --enable-reference-types \
      "$stage/app_bg.wasm" -o "$stage/app_bg.wasm.opt" && mv "$stage/app_bg.wasm.opt" "$stage/app_bg.wasm"
  else
    echo "note: $R/bin/wasm-opt not found, skipping wasm-opt"
  fi
fi
bun scripts/web-warm.mjs "$stage/app_bg.wasm" apps/web/warm.txt
bun scripts/web-page.mjs "$stage"
bun "$project/web/form.ts" "$stage"
bun "$project/web/signin-vault.ts" "$stage"
bun "$project/web/integrate.ts" "$stage"
bun "$project/web/install-qr.ts" "$stage"
WEB="$stage" RELEASE="$RELEASE" bash "$project/embedded/build.sh"