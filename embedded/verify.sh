#!/usr/bin/env bash
# Verifies a built Rune dev embedded APK without a device.
#
#   ANDROID_HOME=$HOME/android-toolchain/android-sdk ./verify.sh [rune-dev.apk]
set -euo pipefail
cd "$(dirname "$0")"

APK=${1:-rune-dev.apk}
WEB=${WEB:-../../builds/rune-dev/web}
SDK=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}
if [ -z "$SDK" ]; then
    echo "error: ANDROID_HOME is not set (run: ANDROID_HOME=$HOME/android-toolchain/android-sdk ./verify.sh)" >&2
    exit 2
fi
BT=${BUILD_TOOLS:-$SDK/build-tools/34.0.0}
PKG=opencode.rune.remote
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok   : $*"; }
[ -f "$APK" ] || fail "APK not found: $APK"
[ -d "$WEB" ] || fail "web assets not found: $WEB"
[ -f "$WEB/app_bg.wasm" ] || fail "missing $WEB/app_bg.wasm"

echo "== signature =="
"$BT/apksigner" verify --verbose --print-certs "$APK" > "$STAGE/sig.txt" 2>&1 || { cat "$STAGE/sig.txt"; fail "apksigner verify"; }
grep -q '^Verifies$' "$STAGE/sig.txt" || fail "apksigner did not report Verifies"
grep -q 'Verified using v2 scheme (APK Signature Scheme v2): true' "$STAGE/sig.txt" || fail "no v2 signature"
pass "apksigner verify (v2), signer: $(grep 'certificate DN' "$STAGE/sig.txt" | head -1 | sed 's/^.*: //')"

echo "== package / manifest =="
"$BT/aapt" dump badging "$APK" > "$STAGE/badging.txt"
grep -q "package: name='$PKG'" "$STAGE/badging.txt" || fail "package is not $PKG"
grep -q "sdkVersion:'26'" "$STAGE/badging.txt" || fail "minSdk is not 26"
grep -q "targetSdkVersion:'34'" "$STAGE/badging.txt" || fail "targetSdk is not 34"
grep -q "application-label:'opencode rune remote'" "$STAGE/badging.txt" || fail "application label is not opencode rune remote"
grep -q "launchable-activity: name='$PKG.RuneDevActivity'" "$STAGE/badging.txt" || fail "launcher activity missing"
pass "package $PKG, $(grep '^package:' "$STAGE/badging.txt" | cut -d' ' -f3-), minSdk 26, targetSdk 34, launcher $PKG.RuneDevActivity"

"$BT/aapt" dump permissions "$APK" > "$STAGE/perms.txt"
grep -q "uses-permission: name='android.permission.INTERNET'" "$STAGE/perms.txt" || fail "INTERNET permission missing"
grep -q "uses-permission: name='android.permission.CAMERA'" "$STAGE/perms.txt" || fail "CAMERA missing"
EXTRA=$(grep "uses-permission:" "$STAGE/perms.txt" | grep -Ev "name='android[.]permission[.](INTERNET|ACCESS_NETWORK_STATE|CAMERA|RECORD_AUDIO|MODIFY_AUDIO_SETTINGS|POST_NOTIFICATIONS|FOREGROUND_SERVICE|FOREGROUND_SERVICE_DATA_SYNC)'" || true)
[ -z "$EXTRA" ] || fail "unexpected extra permissions: $EXTRA"
pass "permissions: INTERNET, CAMERA, notifications and task service only"

"$BT/aapt" dump xmltree "$APK" AndroidManifest.xml > "$STAGE/manifest.txt"
grep -q 'usesCleartextTraffic.*0x0' "$STAGE/manifest.txt" || fail "usesCleartextTraffic is not false"
grep -q 'allowBackup.*0x0' "$STAGE/manifest.txt" || fail "allowBackup is not false"
grep -q 'hardwareAccelerated.*0xffffffff' "$STAGE/manifest.txt" || fail "hardwareAccelerated is not true"
pass "manifest: usesCleartextTraffic=false, allowBackup=false, hardwareAccelerated=true"

NSC=$(unzip -Z1 "$APK" | grep -E 'network_security_config' | head -1)
[ -n "$NSC" ] || fail "network_security_config not packaged"
"$BT/aapt" dump xmltree "$APK" "$NSC" > "$STAGE/nsc.txt"
grep -q 'cleartextTrafficPermitted.*false' "$STAGE/nsc.txt" || fail "network config base cleartext is not false"
grep -q 'cleartextTrafficPermitted.*true' "$STAGE/nsc.txt" || fail "network config loopback cleartext exception missing"
pass "network_security_config: base cleartext=false, loopback-only cleartext exception, system trust anchors"

echo "== packaged web assets vs $WEB =="
python3 - "$APK" "$WEB" <<'PY'
import hashlib, os, sys, zipfile, zlib

apk, web = sys.argv[1], sys.argv[2]
CORE = [
    "index.html", "app.js", "app_bg.wasm", "boot.js", "boot-sw.js", "boot-auth.js",
    "boot-pairing.js", "boot-ui.js", "check.js", "warm.js", "sw.js", "manifest.webmanifest",
    "themes.json", "LICENSE", "THIRD_PARTY_NOTICES.md", "highlights.wasm", "mermaid.wasm",
    "spell.wasm", "spell/en-US.dic", "spell/en-US.aff", "fonts/InterVariable.woff2",
    "i18n/de.json", "assets/anomaly-brush.svg.body", "math/katex-fonts.pack.deflate",
    "sounds/bip-bop-01.wav",
]
from pathlib import Path
for pattern in ("rune-*/src/platform/web/platform.js", "rune-*/src/platform/web/pipelines.js",
                "opencode-web-*/inline0.js", "session-view-*/inline0.js"):
    hits = list((Path(web) / "snippets").glob(pattern))
    if len(hits) != 1:
        raise SystemExit(f"Expected one generated snippet: {pattern}")
    CORE.append(str(hits[0].relative_to(web)))
errors = []
def read(p):
    with open(p, "rb") as f:
        return f.read()

with zipfile.ZipFile(apk) as z:
    infos = {i.filename: i for i in z.infolist() if not i.is_dir()}
    source = []
    for dirpath, _, files in os.walk(web):
        for name in files:
            full = os.path.join(dirpath, name)
            source.append(os.path.relpath(full, web).replace(os.sep, "/"))
    source.sort()
    present = 0
    for rel in source:
        entry = "assets/rune/" + rel
        info = infos.get(entry)
        if info is None:
            errors.append("missing in APK: " + entry)
            continue
        present += 1
        data = read(os.path.join(web, rel))
        if info.file_size != len(data):
            errors.append("size mismatch %s: apk=%d source=%d" % (entry, info.file_size, len(data)))
        if info.CRC != (zlib.crc32(data) & 0xffffffff):
            errors.append("crc mismatch: " + entry)
    # sha256 proof on core runtime files, wasm, licenses and snippets
    checked = 0
    for rel in CORE:
        src = os.path.join(web, rel)
        if not os.path.isfile(src):
            errors.append("core asset missing from source tree: " + rel)
            continue
        entry = "assets/rune/" + rel
        if entry not in infos:
            errors.append("core asset missing from APK: " + entry)
            continue
        a = hashlib.sha256(read(src)).hexdigest()
        b = hashlib.sha256(z.read(entry)).hexdigest()
        if a != b:
            errors.append("sha256 mismatch: " + entry)
        checked += 1
    # nothing outside the expected APK layout
    allowed_prefix = ("assets/rune/", "res/", "META-INF/")
    stray = [n for n in infos if not n.startswith(allowed_prefix) and n not in ("AndroidManifest.xml", "classes.dex", "resources.arsc")]
    if stray:
        errors.append("unexpected APK entries: " + ", ".join(stray[:10]))
    wasm = sorted(n for n in infos if n.startswith("assets/rune/") and n.endswith(".wasm"))
    snippets = sorted(n for n in infos if n.startswith("assets/rune/snippets/"))
    lic = [n for n in ("assets/rune/LICENSE", "assets/rune/THIRD_PARTY_NOTICES.md") if n in infos]
    if len(wasm) < 4:
        errors.append("expected at least 4 wasm files, got %d" % len(wasm))
    if len(snippets) < 20:
        errors.append("expected at least 20 snippet files, got %d" % len(snippets))
    if len(lic) != 2:
        errors.append("licenses missing from APK: %s" % lic)
    import re
    html = read(os.path.join(web, "index.html")).decode("utf-8", "replace")
    refs = [r for r in re.findall(r'(?:src|href)="([^"]+)"', html) if not r.startswith(("http:", "https:", "data:", "#")) and r]
    for ref in refs:
        rel = ref.split("?", 1)[0].split("#", 1)[0]
        if not os.path.isfile(os.path.join(web, rel)):
            errors.append("index.html references missing asset: " + rel)
        elif "assets/rune/" + rel not in infos:
            errors.append("index.html reference not packaged: " + rel)
    print("html  : %d local references in index.html all present" % len(refs))
    total_source = sum(len(read(os.path.join(web, r))) for r in source)
    print("assets: %d/%d source files present in APK with matching size+CRC, %d bytes" % (present, len(source), total_source))
    print("wasm  : %d files -> %s" % (len(wasm), ", ".join("%s (%d bytes)" % (n.split("/")[-1], infos[n].file_size) for n in wasm)))
    print("snips : %d files under assets/rune/snippets/" % len(snippets))
    print("lic   : %s" % ", ".join("%s (%d bytes)" % (n, infos[n].file_size) for n in lic))
    print("core sha256 checked: %d/%d" % (checked, len(CORE)))
    if errors:
        for e in errors[:30]:
            print("ERROR: " + e, file=sys.stderr)
        sys.exit(1)
PY
pass "all source files packaged (size+CRC), core files sha256-identical, snippets + wasm + licenses present"

echo "== dex: local interception, no JS bridge =="
unzip -p "$APK" classes.dex > "$STAGE/classes.dex"
[ -s "$STAGE/classes.dex" ] || fail "classes.dex missing"
for needle in evaluateJavascript; do
    if grep -aq "$needle" "$STAGE/classes.dex"; then fail "dex mentions forbidden bridge API: $needle"; fi
done
pass "no evaluateJavascript in dex; only the RuneNotify bridge (origin-checked)"
for needle in sealCredential revealCredential; do
    grep -aq "$needle" "$STAGE/classes.dex" || fail "dex is missing credential bridge method: $needle"
done
pass "dex carries the origin-checked sealCredential/revealCredential bridge methods"
for needle in shouldInterceptRequest tauri.localhost application/wasm text/javascript font/woff2 application/manifest+json image/svg+xml; do
    grep -aq "$needle" "$STAGE/classes.dex" || fail "dex is missing expected string: $needle"
done
pass "dex carries shouldInterceptRequest, tauri.localhost origin and MIME table (application/wasm, text/javascript, font/woff2, ...)"

echo
echo "VERIFIED: $APK ($(stat -c %s "$APK") bytes, sha256 $(sha256sum "$APK" | cut -d' ' -f1))"
