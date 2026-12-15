# opencode rune remote · embedded Android shell (APK)

Standalone, isolated Android APK that runs the packaged **OpenCode (Rune) web build**
inside an Android WebView. Package: `opencode.rune.remote` — it installs beside older
`ai.opencode.remote` clients and development builds, shares nothing with them, and is
an independent client, not an official OpenCode release. No Gradle, no Rust, no NDK: the same SDK-only pipeline as
`../probe/build.sh` (aapt + d8 + zipalign + apksigner).

## What it does

- Loads the web build from a **packaged local https origin**, `https://tauri.localhost/`
  (RFC 6761 reserved, never resolved). `WebViewClient.shouldInterceptRequest` answers every
  request for that host from `assets/rune/` — see `EmbeddedAssets.java`.
- Serves each file with the **MIME type the build needs**: `application/wasm` (streaming
  compilation of `app_bg.wasm`), `text/javascript`, `text/html`, `application/json`,
  `font/woff2`, `application/manifest+json`, `image/svg+xml`, `text/markdown`,
  `audio/wav`, `application/octet-stream` for the `.deflate` packs. Path traversal
  (`..`, `%2e%2e`, backslashes, NUL, empty segments) is rejected with 404.
- The native notification bridge is restricted to the packaged origin. See `RuneDevActivity.java` and `verify.sh`.
- **Allows https servers**: requests for any other host return `null` and go to WebView/network
  untouched, so the page can pair with and call any https OpenCode server (CORS is the server's
  `--cors` decision, as upstream documents). `https://` navigation is allowed in-app; `http://`
  navigation is allowed only for loopback (`localhost`, `127.0.0.1`, `::1`), everything else
  (`file:`, `content:`, intents, remote cleartext) is blocked.
- Credentials are entered only in the page itself. No server or debugging intent extras, URL logs or console relay.
- Native task-watch credentials (`task-watch` preferences) are stored only as an Android Keystore
  AES-GCM envelope (`v1:<base64 IV>:<base64 ciphertext+tag>`, key alias `task-watch-credentials`).
  Legacy plaintext `server`/`auth` entries are migrated on load and removed; any decryption or
  parsing failure clears the stored credentials and disables task watching without crashing.
- The WebView page's opt-in persistent credential (`opencode-rune.signin`, a JSON map keyed by
  server) is sealed under a dedicated Android Keystore AES-GCM key (alias `signin-credentials`,
  distinct from the task-watch alias) through the origin-checked `RuneNotify` bridge
  (`sealCredential`/`revealCredential`), using the same `v1:<base64 IV>:<base64 ciphertext+tag>`
  envelope as task-watch credentials. Only the sealed envelope is stored in Web Storage. Legacy
  plaintext is migrated to a sealed envelope and removed on first read; any seal, reveal or parse
  failure clears the key and never falls back to plaintext. Without the bridge (desktop, other
  pages) the page keeps the original plaintext behavior, and every other `localStorage` key plus
  all `sessionStorage` behavior is unchanged; sessionStorage is non-persistent Web Storage scoped
  to the page session.
  Audit note: the emitted `boot-auth.js` is rewritten at build time by `web/signin-vault.ts`;
  the sealing logic lives in the unit-tested `web/signin-vault.js`, and the native methods reject
  any caller whose main-frame URL is not the packaged `https://tauri.localhost` origin and never
  log plaintext, envelopes or tokens.
- Manifest: `INTERNET` and `CAMERA` (requested only when scanning a pairing QR code); `allowBackup=false`,
  `usesCleartextTraffic=false`, `exported` launcher activity, `adjustResize` for the composer,
  `configChanges` so rotation does not reload the Wasm. `network_security_config` keeps
  cleartext off except loopback. WebView 158 accepted the USB loopback test on Android 13.
- `sw.js` is answered 404 on purpose: the shell is already packaged, and a service worker would
  take over fetches that WebView does not route through `shouldInterceptRequest` on every
  version. `boot.js` catches the rejected registration and the page stays uncontrolled.
- WebView remote debugging is disabled.

## Assets (verified)

Source: `../../builds/rune-dev/web` (`WEB=` overrides), staged into
`assets/rune/` at build time. It is byte-identical to the official prebuilt artifact
`opencode-rune-web-2f3114d433a17e55a5221431f8d2b3cc1d746713` (GitHub Actions run
`49103575439`, artifact `16672231250`, dev `2f3114d433a17e55a5221431f8d2b3cc1d746713` for
`anomalyco/opencode-rune`), verified by sha256:

| file | sha256 |
| --- | --- |
| `app_bg.wasm` (32,064,298 B) | `b55d0dfbc5e610889e34b6fdd5c562a27a50d5ecccc19f3402a85ea323ba6d78` |
| `app.js` (219,504 B) | `ff8821aa03d2f9ca8dca69c582745fe72bda5fcbee9d64c40fc11497712bf14a` |

175 files / 59,242,768 bytes are packaged, including `snippets/` (21 files),
`app_bg.wasm`, `highlights.wasm`, `mermaid.wasm`, `spell.wasm`, `fonts/`, `i18n/`,
`icons/`, `sounds/`, `spell/`, `math/`, `assets/`, `themes.json`,
`LICENSE` and `THIRD_PARTY_NOTICES.md`.

## Build

Prerequisites: JDK 17 (`javac`), Android SDK with `build-tools;34.0.0` and
`platforms;android-34`, and a debug keystore (`$HOME/.android/debug.keystore`, created with the
standard public `androiddebugkey` password if absent). No network, no Gradle.

```sh
cd /path/to/opencode-remote/embedded
ANDROID_HOME=$HOME/android-toolchain/android-sdk ./build.sh
ANDROID_HOME=$HOME/android-toolchain/android-sdk ./verify.sh rune-dev.apk
```

`build.sh` hardlinks `builds/rune-dev/web` into `build/assets/rune/`, compiles
`src/**/*.java` against `android.jar`, dexes with `d8 --min-api 26`, packages with `aapt`
(manifest + `res/` + assets), zipaligns, signs with the debug key, runs `apksigner verify`
and then `verify.sh`. Output: `rune-dev.apk` (+ `.idsig`), sha256 printed. The current build:

- `rune-dev.apk` — 22,800,341 bytes, sha256
  `37e825812858fcdeaef171ac8f5edd0570cddee4c0efb127bfc6610e38c25c0d`
- APK Signature Scheme v2 + v3, debug certificate `C=US, O=Android, CN=Android Debug`

## Verification (`verify.sh`, no device)

Host crypto/migration test (no Android SDK needed):

```sh
./test.sh
```

`test.sh` compiles `TaskWatchCrypto`, `TaskWatchVault` and `TaskWatchVaultTest` with JDK 17
(`--release 11 -Xlint:all,-options -Werror`) and checks envelope format/random IV, encrypted
persistence, plaintext migration and fail-closed corruption/key-failure handling.

- signature verifies (v2) and signer DN is the debug cert;
- `aapt dump badging`: package `opencode.rune.remote`, versionCode 1001,
  versionName `0.1.0`, minSdk 26, targetSdk 34, launcher
  `opencode.rune.remote.RuneDevActivity`;
- `INTERNET` and `CAMERA` (requested only when scanning a pairing QR code);
- manifest booleans: `usesCleartextTraffic=false`, `allowBackup=false`,
  `hardwareAccelerated=true`; network config base cleartext false + loopback-only exception;
- every one of the 175 source files is present under `assets/rune/<rel>` with matching
  uncompressed size and CRC32 (59,242,768 bytes), `index.html`'s 36 local references all
  resolve and are packaged, and 29 core files (wasm, boot/app modules, one snippet per bundle,
  fonts, dictionary, license) are sha256-identical to the source tree;
- `classes.dex` contains no `addJavascriptInterface`, `evaluateJavascript` or
  `JavascriptInterface`, and does contain `shouldInterceptRequest`, `tauri.localhost` and the
  MIME table.

## Device validation

Mi 10 Pro: installed and opened the packaged sign-in screen without a USB relay (see ../evidence/standalone.png). The corrected tauri.localhost build paired to an isolated server over USB and displayed live session title changes (see ../evidence/authenticated.png and afterEvent.png). On a device, JSPI
(`WebAssembly.Suspending`) and WebGPU availability are properties of the installed WebView
Chromium build (upstream requires Chrome/Edge 137-class WebView); the page itself reports that
and falls back to its CPU canvas without WebGPU. Service-worker caching is disabled, so a cold
start reads the shell from the APK each time.

Launch:

```sh
adb install -r rune-dev.apk
adb shell am start -n opencode.rune.remote/.RuneDevActivity
adb shell am start -n opencode.rune.remote/.RuneDevActivity --ez check true
```

QR: apply `web/rune-mobile.patch` in Rune upstream. Camera capture is restricted to video at the packaged origin. Local fallback: jsQR 1.4.0 (Apache-2.0, `web/vendor/jsQR.LICENSE`).

## Release

Production key (one-time, done by the owner, **never** committed; `*.jks`/`*.keystore` are
gitignored, keep the file and its passwords in a password manager + offline backup — losing it
means users must uninstall to update):

```sh
keytool -genkeypair -v -keystore ~/keys/rune-remote-release.jks -alias rune-remote \
  -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Rune Remote,O=<you>,C=FR"
```

Build (passwords from files with mode 600, or `KEYSTORE_PASS`/`KEY_PASS` env; never on the command line):

```sh
RELEASE=1 VERSION_CODE=1001 VERSION_NAME=0.1.0 \
KEYSTORE=~/keys/rune-remote-release.jks KEY_ALIAS=rune-remote \
KEYSTORE_PASS_FILE=~/keys/rune-remote.pass KEY_PASS_FILE=~/keys/rune-remote.pass \
ANDROID_HOME=$HOME/android-toolchain/android-sdk web/build.sh
```

`RELEASE=1` builds wasm with `--release` (opt-level 3, no debuginfo, thin LTO, 1 CGU), runs
`builds/rune-dev/bin/wasm-opt -Oz` when present, signs with the release key (the debug key is
never used) and writes `embedded/app-version.json`. `VERSION_CODE`/`VERSION_NAME` override the
manifest via aapt in any mode; versionCode must increase on every release. Note: an APK signed
with the release key cannot update one signed with the debug key (uninstall first).

## Update check

Publish the APK (https), put its URL in `embedded/app-version.json` and copy that file to
`~/.config/opencode-remote/app-version.json` on the PC (or `OPENCODE_REMOTE_APP_VERSION=/abs/path`).
The companion RPC `rune.remote-ui` → `appVersion` returns it; see ../companion/README.md.

Rendering: `web/rune-engine.patch` enables Rune's specialised rectangle and image pipelines on WebGPU (upstream builds them only for Windows, Linux and native Android). `web/build.sh` applies it to the engine checkout in this build's private cargo home; the desktop app is untouched. If a Rune update breaks it, the build stops at `git apply`.
