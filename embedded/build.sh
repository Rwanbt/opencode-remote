#!/usr/bin/env bash
# Builds the standalone isolated opencode rune remote WebView APK (opencode.rune.remote).
#
#   ANDROID_HOME=$HOME/android-toolchain/android-sdk ./build.sh
#
# Uses the verified prebuilt web assets from builds/rune-dev/web (override with WEB=...), stages
# them under assets/rune/, and packages everything with the SDK build-tools (same no-Gradle
# approach as ../probe/build.sh). Output: rune-dev.apk (+ rune-dev.apk.idsig), then verify.sh.
#
# Release signing (RELEASE=1): never uses the debug key; requires
#   KEYSTORE=/abs/path/release.jks KEY_ALIAS=rune-remote
#   KEYSTORE_PASS_FILE=/abs/file  (or KEYSTORE_PASS env)   KEY_PASS_FILE / KEY_PASS (default: store pass)
# Optional: VERSION_CODE=<int> VERSION_NAME=<str> (any mode; default from AndroidManifest.xml),
#   OUT=<apk name> (default rune-dev.apk, release: rune-remote-$VERSION_NAME.apk).
# Release also writes app-version.json next to the APK (fill "url", then copy to
# ~/.config/opencode-remote/app-version.json for the companion appVersion RPC).
set -euo pipefail
cd "$(dirname "$0")"

WEB=${WEB:-../../builds/rune-dev/web}
SDK=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}
if [ -z "$SDK" ]; then
    echo "error: ANDROID_HOME is not set (run: ANDROID_HOME=$HOME/android-toolchain/android-sdk ./build.sh)" >&2
    exit 2
fi
BUILD_TOOLS=${BUILD_TOOLS:-$SDK/build-tools/34.0.0}
JAR=${ANDROID_JAR:-$SDK/platforms/android-34/android.jar}
RELEASE=${RELEASE:-0}
VERSION_CODE=${VERSION_CODE:-}
VERSION_NAME=${VERSION_NAME:-}
if [ "$RELEASE" = 1 ]; then
    : "${KEYSTORE:?RELEASE=1 requires KEYSTORE (production keystore path)}"
    : "${KEY_ALIAS:?RELEASE=1 requires KEY_ALIAS}"
    OUT=${OUT:-opencode-rune-remote-${VERSION_NAME:-release}.apk}
else
    KEYSTORE=${DEBUG_KEYSTORE:-$HOME/.android/debug.keystore}
    OUT=${OUT:-rune-dev.apk}
fi
STAGE=build

fail() { echo "error: $*" >&2; exit 1; }

[ -d "$WEB" ] || fail "web assets not found: $WEB"
for f in index.html app.js app_bg.wasm boot.js boot-sw.js boot-auth.js boot-pairing.js boot-ui.js \
         check.js warm.js sw.js manifest.webmanifest themes.json LICENSE THIRD_PARTY_NOTICES.md \
         highlights.wasm mermaid.wasm spell.wasm; do
    [ -f "$WEB/$f" ] || fail "missing web asset: $WEB/$f"
done
for d in snippets fonts i18n icons sounds spell math assets; do
    [ -d "$WEB/$d" ] || fail "missing web asset folder: $WEB/$d"
done
[ -x "$BUILD_TOOLS/aapt" ] || fail "aapt not found in $BUILD_TOOLS"
[ -x "$BUILD_TOOLS/d8" ] || fail "d8 not found in $BUILD_TOOLS"
[ -x "$BUILD_TOOLS/zipalign" ] || fail "zipalign not found in $BUILD_TOOLS"
[ -x "$BUILD_TOOLS/apksigner" ] || fail "apksigner not found in $BUILD_TOOLS"
[ -f "$JAR" ] || fail "android.jar not found: $JAR"
command -v javac >/dev/null || fail "javac (JDK 17) not on PATH"

echo "web assets : $WEB"
echo "sdk        : $SDK"

rm -rf "$STAGE"
mkdir -p "$STAGE/classes" "$STAGE/dex" "$STAGE/assets/rune"

# Stage the verified web build. Hardlink when the build tree is on the same filesystem (no copy).
if ! cp -al "$WEB/." "$STAGE/assets/rune/" 2>/dev/null; then
    rm -rf "$STAGE/assets/rune"
    mkdir -p "$STAGE/assets/rune"
    cp -a "$WEB/." "$STAGE/assets/rune/"
fi

echo "[1/6] javac"
find src -name '*.java' -print0 | xargs -0 javac --release 11 -encoding UTF-8 -Xlint:all,-options -Werror -cp "$JAR" -d "$STAGE/classes"

echo "[2/6] d8"
find "$STAGE/classes" -name '*.class' -print0 | xargs -0 "$BUILD_TOOLS/d8" --min-api 26 --lib "$JAR" --output "$STAGE/dex"

echo "[3/6] aapt package (manifest, res, assets)"
VERSION_ARGS=()
[ -z "$VERSION_CODE" ] || { [[ "$VERSION_CODE" =~ ^[1-9][0-9]{0,9}$ ]] || fail "VERSION_CODE must be a positive integer"; VERSION_ARGS+=(--version-code "$VERSION_CODE"); }
[ -z "$VERSION_NAME" ] || VERSION_ARGS+=(--version-name "$VERSION_NAME")
"$BUILD_TOOLS/aapt" package -f ${VERSION_ARGS[@]+"${VERSION_ARGS[@]}"} -M AndroidManifest.xml -I "$JAR" -S res -A "$STAGE/assets" -F "$STAGE/base.apk"
( cd "$STAGE/dex" && "$BUILD_TOOLS/aapt" add "../base.apk" classes.dex >/dev/null )

echo "[4/6] zipalign"
"$BUILD_TOOLS/zipalign" -f 4 "$STAGE/base.apk" "$STAGE/aligned.apk"

rm -f "$OUT" "$OUT.idsig"
if [ "$RELEASE" = 1 ]; then
    echo "[5/6] apksigner sign (release key alias: $KEY_ALIAS)"
    [ -f "$KEYSTORE" ] || fail "release keystore not found: $KEYSTORE"
    if [ -n "${KEYSTORE_PASS_FILE:-}" ]; then KS_PASS=(--ks-pass "file:$KEYSTORE_PASS_FILE")
    elif [ -n "${KEYSTORE_PASS:-}" ]; then KS_PASS=(--ks-pass env:KEYSTORE_PASS)
    else fail "set KEYSTORE_PASS_FILE or KEYSTORE_PASS"; fi
    if [ -n "${KEY_PASS_FILE:-}" ]; then KEY_PASS_ARG=(--key-pass "file:$KEY_PASS_FILE")
    elif [ -n "${KEY_PASS:-}" ]; then KEY_PASS_ARG=(--key-pass env:KEY_PASS)
    else KEY_PASS_ARG=(); fi
    "$BUILD_TOOLS/apksigner" sign --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" "${KS_PASS[@]}" \
        ${KEY_PASS_ARG[@]+"${KEY_PASS_ARG[@]}"} --out "$OUT" "$STAGE/aligned.apk"
else
    echo "[5/6] apksigner sign (debug key: $KEYSTORE)"
    if [ ! -f "$KEYSTORE" ]; then
        mkdir -p "$(dirname "$KEYSTORE")"
        keytool -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android \
            -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
            -dname "CN=Android Debug,O=Android,C=US" >/dev/null
    fi
    "$BUILD_TOOLS/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android \
        --out "$OUT" "$STAGE/aligned.apk"
fi

echo "[6/6] verify"
"$BUILD_TOOLS/apksigner" verify --verbose "$OUT" | sed -n '1,8p'
if [ "${SKIP_VERIFY:-0}" != "1" ]; then
    WEB="$WEB" ./verify.sh "$OUT"
fi
echo
echo "APK      : $(pwd)/$OUT"
echo "size     : $(stat -c %s "$OUT") bytes ($(du -h "$OUT" | cut -f1))"
echo "sha256   : $(sha256sum "$OUT" | cut -d' ' -f1)"
if [ "$RELEASE" = 1 ]; then
    badging=$("$BUILD_TOOLS/aapt" dump badging "$OUT" | head -1)
    vc=$(sed -n "s/.*versionCode='\([0-9]*\)'.*/\1/p" <<<"$badging")
    vn=$(sed -n "s/.*versionName='\([^']*\)'.*/\1/p" <<<"$badging")
    printf '{\n  "versionCode": %s,\n  "versionName": "%s",\n  "url": "https://REPLACE-ME/%s",\n  "sha256": "%s"\n}\n' \
        "$vc" "$vn" "$(basename "$OUT")" "$(sha256sum "$OUT" | cut -d' ' -f1)" > app-version.json
    echo "manifest : $(pwd)/app-version.json (set url, then copy to ~/.config/opencode-remote/)"
fi
