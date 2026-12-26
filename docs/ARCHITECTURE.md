# Architecture and technical reference

This document describes how **opencode rune remote** is built and how its parts fit together. It is a
reference for the code that exists in this repository, not a delivery plan. For build/signing steps
see [embedded/README.md](../embedded/README.md); for the PC companion contract see
[companion/README.md](../companion/README.md); for plugin discovery details see
[bridge/README.md](../bridge/README.md).

## 1. Purpose and system context

opencode rune remote is an independent Android client for an OpenCode V2 server. The computer runs
the OpenCode service and the agent sessions; the phone runs the packaged Rune Web UI (compiled to
WebAssembly) inside an Android WebView and talks to the server over HTTPS. It is not an official
OpenCode release and does not modify the desktop Rune installation.

```mermaid
flowchart LR
  subgraph Phone["Android phone — opencode.rune.remote"]
    Activity["RuneDevActivity<br/>WebView + lifecycle"]
    Assets["EmbeddedAssets / LocalOriginClient<br/>https://tauri.localhost assets"]
    Web["Rune Web build (WASM)<br/>boot.js + remote-ui.js + renderer.js<br/>signin-vault + QR scanner + mobile CSS"]
    Bridge["RuneNotify bridge<br/>origin-checked JS interface"]
    Keystore["AndroidKeyStore<br/>AES-GCM aliases"]
    Watch["TaskWatchService / TaskCheckJob<br/>notifications + 15 min job"]
    Activity --> Assets
    Activity --> Web
    Web <--> Bridge
    Bridge --> Keystore
    Bridge --> Watch
    Assets --> Web
  end

  subgraph PC["PC — OpenCode V2 server"]
    Server["OpenCode HTTP API<br/>REST + SSE /api/event"]
    Companion["rune.remote-ui companion plugin<br/>list / bundle / appVersion RPC"]
    Discovery["bridge discovery<br/>Rune profile plugins + trust DB"]
    Compiler["remote-psbc compiler<br/>PSBC bytecode"]
    Server --> Companion
    Companion --> Discovery
    Companion --> Compiler
  end

  Web <-->|"HTTPS REST / SSE / RPC<br/>Basic auth"| Server
  Phone -.->|"Optional HTTPS APK download"| Update["GitHub release<br/>app-version.json"]
  Companion -.->|"owner app-version.json"| Update
```

The repository has four runtime-facing pieces and two test/tooling pieces:

| Path | Role |
| --- | --- |
| `embedded/` | Native Android shell, WebView asset serving, origin policy, native bridge, notification/task watch service, APK packaging and verification. |
| `web/` | Build orchestration (`build.sh`), Rune patches (`rune-mobile.patch`, `rune-engine.patch`), and browser-side transforms/scripts injected into the packaged Rune Web build. |
| `companion/` | OpenCode V2 server plugin exposing the `rune.remote-ui` RPC used by the phone for desktop plugin bundles and update checks. |
| `bridge/` | Read-only discovery of trusted desktop Rune UI plugins and local bytecode packaging helpers used by the companion. |
| `compiler/` | `remote-psbc`: stdin/stdout wrapper around Rune's PsychoScript precompiler. |
| `probe/` | Minimal diagnostic Android WebView APK used for device/WebView experiments; not shipped as the client. |

## 2. Android shell

### 2.1 Packaged origin and navigation policy

The WebView loads the packaged page from a private local origin:

- **Origin**: `https://tauri.localhost/` (reserved name, never resolves on the network).
- **Asset serving**: `LocalOriginClient.shouldInterceptRequest` delegates requests for that origin to
  `EmbeddedAssets.intercept`. Files are read from APK `assets/rune/` (staged from the verified web
  build), with explicit MIME types including `application/wasm` for streaming WebAssembly compilation,
  `text/javascript`, `font/woff2`, `application/manifest+json` and the other asset types.
- **Path safety**: `EmbeddedAssets.resolve` rejects traversal (`..`, empty segments, backslashes, NUL,
  malformed encodings) with 404. Responses are `Cache-Control: no-cache` with `X-Content-Type-Options:
  nosniff`.
- **Service worker disabled**: requests for `sw.js` return 404 on purpose; the shell is already
  packaged and a service worker could intercept requests outside the shell's origin interception.
- **External requests**: any URL that is not the packaged origin is returned as `null` from
  `shouldInterceptRequest`, leaving it to WebView/network. Main-frame navigation to another HTTPS page
  opens the system browser so foreign pages never run with the packaged origin or its bridge/storage.
  Cleartext HTTP is disabled by `network_security_config`, with loopback only (`localhost`/`127.0.0.1`,
  used for local development/ADB reverse).
- **Manifest**: package `opencode.rune.remote`, minSdk 26, targetSdk 34, label “opencode rune
  remote”, `allowBackup=false`, `hardwareAccelerated=true`, `usesCleartextTraffic=false`, launcher
  activity `RuneDevActivity` with `adjustResize`, `configChanges` and exported=true; services
  `TaskWatchService` and `TaskCheckJob` are non-exported. Permissions are limited to network,
  notification, foreground data-sync, camera, microphone and audio settings.

`RuneDevActivity.pageUrl` builds the page URL. Intent extras accepted from notifications are
restricted: `session` is only forwarded when a stored watched server matches the `server` extra, and
`language` must be a short lowercase code. Release builds call
`WebView.setWebContentsDebuggingEnabled(false)`; `embedded/verify.sh` also rejects the dex containing
`evaluateJavascript`.

### 2.2 Native bridge: `RuneNotify`

The only JavaScript interface exposed to the page is the inner `Notify` class registered as
`RuneNotify`. Every method checks `packaged()`: the current main-frame URL must be HTTPS on host
`tauri.localhost`. The bridge never logs plaintext credentials or envelopes.

| Method | Purpose | Validation |
| --- | --- | --- |
| `watch(serverUrl, authorization)` | Tell the native shell which server to watch for background task notifications. | Packaged origin; URL must be HTTPS or the loopback dev address `http://127.0.0.1:18792`; stores credentials only through `TaskWatch.configure` (encrypted). Requests notification permission on Android 13+. |
| `busy(boolean)` | Tells the shell whether a task is currently running while the app is foregrounded. | Packaged origin only. |
| `versionCode()` | Returns the installed APK's `versionCode` for the update banner. | PackageManager lookup; numeric result. |
| `sealCredential(plaintext)` | Seals a UTF-8 string with the `signin-credentials` AndroidKeyStore AES-GCM key. | Packaged origin; returns `v1:<base64 iv>:<base64 ciphertext+tag>` or `null` on any error. |
| `revealCredential(envelope)` | Opens an envelope with the `signin-credentials` key. | Packaged origin; returns plaintext or `null` on any error. |

### 2.3 Credential encryption at rest

Two independent AndroidKeyStore AES-GCM keys exist, each used only with the versioned envelope in
`TaskWatchCrypto` (`v1:<base64 IV>:<base64 ciphertext+tag>`, 256-bit AES, GCM, 128-bit tag, random IV):

1. **`task-watch-credentials`** — protects the task-watch credentials stored in private
   SharedPreferences `task-watch`. `TaskWatchVault` keeps only the sealed `credentials` entry;
   legacy plaintext `server`/`auth` entries are migrated on first load and removed. Any
   decryption/parsing failure clears the stored credentials and disables watching without crashing.
2. **`signin-credentials`** — protects the WebView's opt-in persistent sign-in credential
   `opencode-rune.signin` (a JSON map keyed by server). `web/signin-vault.js` rewrites `boot-auth.js`
   so reads/writes of that one key go through `RuneNotify.sealCredential`/`revealCredential`; legacy
   plaintext JSON is migrated and removed on first read. Any seal/reveal/parse failure removes the key
   and returns an empty map rather than falling back to plaintext. Without the bridge (desktop/normal
   browser/tests) the original plaintext behavior is unchanged. Other `localStorage` keys and all
   `sessionStorage` behavior are not modified by this transform.

`AndroidKeystoreKeyProvider` generates keys inside AndroidKeyStore on first use and never persists
key material in the app. Host crypto/migration tests live in `embedded/test/` and run with
`embedded/test.sh` (38 checks).

### 2.4 Background task watching and notifications

The web page calls `RuneNotify.watch(server, authorization)` after boot and periodically reports
`busy` from `/api/session/active`. On `onPause`, if a task was running the activity starts
`TaskWatchService` as a data-sync foreground service with a silent low-importance “Tâche en cours”
notification; otherwise it schedules `TaskCheckJob` (JobScheduler, network required, 15-minute
period). On `onResume` the service/job is cancelled and notifications are cleared.

`TaskWatch.check(before)` performs one poll:

- `GET /api/session/active` (Basic auth from the stored watched credentials), filters root sessions
  (`parentID` empty) and tracks transitions in the remembered-running set;
- for sessions that finished, reads `GET /api/session/{id}` and
  `/api/session/{id}/message?limit=8` to derive title and the last `idle` outcome;
- checks `GET /api/permission/request` and each running session's `/api/session/{id}/form` for
  action-required alerts.

Deduplication uses the SharedPreferences `alerted` set (capped at 300 keys). Alerts use the
`tasks-alerts` high-importance channel; tap targets carry `session` and watched `server` extras and
open `RuneDevActivity`, which only restores the session if it matches the stored watched server.
While backgrounded, `TaskWatchService` polls every 4 seconds until no root session is running, then
schedules the periodic job and stops. `TaskCheckJob` runs the same check when the app is closed.

## 3. Packaged Rune Web build

### 3.1 Upstream pin and build pipeline

The mobile client is built from a dedicated `../rune-upstream` checkout pinned in `web/build.sh`:

- Rune upstream revision: `2f3114d433a17e55a5221431f8d2b3cc1d746713`;
- Rune engine checkout revision: `d1bc8097ac0fc9231a1e20c6ba032f9107046232` (git dependency of Rune);
- prebuilt Rune Web artifact downloaded and SHA-256 verified by `prepare-web.sh`
  (`3a15010f9942bb20fc679be88e30355b1a8ae1a6d5327b813ae515ce670f5ee9`);
- toolchain: Rust 1.99.1 + wasm32-unknown-unknown, `wasm-bindgen 0.2.129`, Bun, JDK 17 and Android SDK
  platform 34 / build-tools 34.0.0.

`web/build.sh` performs these stages:

1. Verify the prepared Rune Web artifact inventory/hashes.
2. Require `../rune-upstream` at the pinned revision, apply `web/rune-engine.patch` to the build's
   private Cargo git checkout (never the user's `~/.cargo` or desktop install) and compile
   `opencode-web` for `wasm32-unknown-unknown` (release profile with thin LTO, one codegen unit,
   opt-level 3 when `RELEASE=1`; optional `wasm-opt` when present).
3. Run `wasm-bindgen` into a fresh staging directory, warm the Wasm module, generate the page shell,
   then apply the browser-side transforms in order:
   - `web/form.ts` — adjusts the login form URL placeholder and appends `mobile.css`;
   - `web/signin-vault.ts` — replaces `boot-auth.js`'s plaintext read/write helpers for the sign-in
     key with the Android Keystore sealing bridge logic;
   - `web/integrate.ts` — prepends `remote-ui.js` and `renderer.js` imports, disables optimistic
     boot before authentication, and awaits remote plugin preparation only after verified boot;
   - `web/install-qr.ts` — injects the QR-scanner button, local `jsQR` copy and `qr-entry.js` hook.
4. `embedded/build.sh` stages the web output into `assets/rune/`, compiles Java sources with
   `javac --release 11`, dexes with `d8 --min-api 26`, packages with `aapt`, aligns with
   `zipalign`, signs with `apksigner`, and runs `embedded/verify.sh`.

`web/rune-mobile.patch` contains the mobile-only Rune source changes; `web/rune-engine.patch`
contains web renderer/performance changes. `scripts/check-rune-patches.sh` verifies both patches
apply and reverse-apply cleanly against their pinned revisions; `scripts/update-rune.sh` moves the
build checkout to another Rune revision and re-applies the mobile patch without touching the desktop
application.

### 3.2 Rune patches

`web/rune-mobile.patch` changes these areas of the Rune host for the mobile web build:

- **Touch/mobile UI and input**: composer/toolbar/touch handling, narrow layout behaviour and
  picker/dialog interactions tuned for Android WebView and phone keyboards.
- **Session timeline and media**: image cache retry/markdown/menu handling, timeline parts,
  attachment upload/transfer handling for the phone client.
- **Remote plugins**: new `apps/desktop/src/plugin_host/runtime/remote.rs` and boot/module hooks load
  the bundles verified and approved by `remote-ui.js` through the globals
  `__runeRemotePlugins` and `__runeRemoteAccepted`; web audio capture/playback backends are added
  under `crates/opencode-plugin-runtime/src/audio/web.rs` with supporting catalog/feature changes.
- **Servers and connection UI**: QR-scan hook in the Add server dialog, server registry/primary
  display-name handling, offline name-only save for server edits, and a name-only edit dialog for
  the primary remote server; connect view/lockfile dependency updates for the new web audio/catalog
  features.
- **WASM target adjustments**: lockfile/dependency updates and wasm-compatible branches where the
  desktop native APIs are unavailable.

`web/rune-engine.patch` modifies the Rune rendering engine (checked out as a Cargo git dependency):
it enables the specialised rectangle/image pipelines on web/WebGPU builds (upstream limits them to
native desktop platforms), adjusts the web bridge, and adds CPU-canvas raster/blend/shadow
optimizations used by the mobile renderer fallback.

### 3.3 Renderer selection (`web/renderer.js`)

Before `boot.js` starts, `chooseRenderer()` sets `globalThis.RUNE_CPU_FIRST`:

- saved choice is stored in `localStorage['rune.remote.renderer']` as `{mode, build}`, keyed by
  Chromium major version (`Chrome/…`) so a WebView update re-evaluates the choice;
- on older Adreno 2xx–6xx GPUs the initial mode is `only` (CPU canvas); other GPUs start with
  `auto` (Rune's default CPU-first startup with WebGPU handover);
- in `auto` mode the script samples scroll frame intervals after startup; if median frame interval
  exceeds 28 ms over at least 180 frames, the next start is persisted as `only`;
- `RUNE_CPU_FIRST` from the environment/URL overrides the script.

### 3.4 Remote UI preparation (`web/remote-ui.js`)

After verified boot (the build ensures the origin is authenticated and the page has reached
`readyVerified`), `prepare(server, authorization, readBody, current)` runs:

1. **Update check** — calls the companion `appVersion` RPC; if `versionCode` is newer than
   `RuneNotify.versionCode()`, shows a banner linking to the HTTPS APK URL unless that versionCode
   was dismissed (`rune.remote.dismissedVersion`).
2. **Task watch registration** — calls `RuneNotify.watch(server, authorization)` and polls
   `/api/session/active` to call `RuneNotify.busy(...)`.
3. **Desktop plugin sync** — calls `rune.remote-ui` `list`, then `bundle` for allowlisted entries,
   verifies each bundle locally, asks for user consent and exposes accepted bundles to the Rune
   plugin host via `__runeRemotePlugins` / `__runeRemoteAccepted`. A failed catalogue or bundle
   skips only that plugin/server; the app starts without remote plugins.
4. **Change polling** — every 60 s while visible, re-reads `list` and shows an “Extensions du PC
   modifiées” reload banner when the allowlisted `id:sourceHash` set differs from the loaded set.

Step 3 also reads the other saved HTTPS servers, and adds the plugins the launch server does not have.
The banner of step 4 watches the launch server only.

The server URL must be HTTPS (or the loopback USB test address) with no credentials, query or
fragment; the RPC budget is 8 MiB total, at most 16 plugins and an 8 s network timeout. Consent is
bound to a SHA-256 over the exact bundle JSON and stored in localStorage key
`rune.remote.consent:<JSON [server,id]>`; when the digest changes the user is asked again. The
consent dialog uses `textContent` only and explicitly states that accepted extensions run precompiled
with Rune plugin-host service privileges.

### 3.4.1 Local-voice bridge on mobile

`web/rune-mobile.patch` extends the wasm `Audio` capture handle with a `Chunk()` method that
returns new PCM16 samples from the browser microphone while `StopAsync` still returns the whole
recording. Audio playback resumes its WebAudio context during the plugin call so Android
WebView autoplay rules do not leave it suspended.

The optional `rune.local-voice` companion RPC (registered when the owner sets
`OPENCODE_REMOTE_LOCAL_VOICE_ROOT` or `~/.config/opencode-remote/local-voice.json`) runs STT/TTS
inference on the PC: `companion/voice_stt.py` streams phone PCM through the same native Cactus
engine as the desktop lab, and one warm `lab/tts.py --worker` process returns progressive WAV
frames. The plugin `opencode-local-voice` selects this path when `Process` is absent, keeps the
phone microphone and speaker as the only audio endpoints, falls back to `transcribe` when an
older runtime has no `Chunk()`, and fails closed when the host bridge is unavailable. See
`companion/README.md` for the wire contract and bounds.

### 3.5 QR pairing

`web/qr.js` and `web/qr-entry.js` provide a local pairing QR scanner for the mobile web shell.
`install-qr.ts` adds a “Scanner un QR code” button to the login form and the Add server dialog hook
(`__runeScanPairing`). Camera frames are passed to the bundled `jsQR` locally, never sent to a
network endpoint, and the scanned pairing link is submitted through the normal pairing flow.

## 4. Server model and authentication

### 4.1 Server roles and persistence

The Rune runtime distinguishes:

- **Primary server** — the app's own server slot (`ServerKey::sidecar`). On Android it is bound to
  the server the page is launched/paired with; `opencode-rune.server` stores the remembered URL.
  In 0.1.1 a custom display name for a remote primary server is stored in
  `opencode.global.dat:server` under `primary: {url, name}` and resolved by the server registry.
- **Saved HTTP servers** — address-added servers in Rune's `opencode.global.dat:server` JSON
  `list`, each in `{type:"http", http:{url, username?, password?}, displayName?}` form (Rune's
  standard saved-server format). `list` sessions share one registry per app process; changes bump
  the server version and are picked up by runtime sync/health.
- **Plugin-contributed servers** — listed by trusted Rune UI plugins through the plugin host.

Server health is probed with `GET /api/info` using HTTP Basic credentials (username defaults to
`opencode`). A name-only edit of a saved server with unchanged URL and credentials saves directly
without requiring a server response; changing address or credentials still requires a successful
check. The edit dialog for the primary remote server only edits its display name.

Authentication uses HTTP Basic (`Authorization: Basic base64(opencode:password)`) on server API
requests; the persistent credential map `opencode-rune.signin` is sealed by the Android bridge as
described in section 2.3. The page can reach any HTTPS OpenCode server subject to the server's CORS
and authentication configuration.

### 4.2 Companion RPC (`rune.remote-ui`)

The PC companion is an OpenCode V2 server plugin (`companion/src/`). It registers RPC id
`rune.remote-ui` with three methods:

| Method | Input | Output |
| --- | --- | --- |
| `list` | `{}` | `{plugins:[{id, sourceHash, name, version, contract, entry, tier, allowlisted, fileCount}]}` |
| `bundle` | `{id, sourceHash}` | Full `packageScripts(id)` result: `{version:1, id, contract, entry, sourceHash, manifest, scripts:[{path, sha256, bytecode}], assets:[{path, text}]}` |
| `appVersion` | `{}` | `{available:false}` or `{available:true, versionCode, versionName, url, sha256}` |

Over OpenCode's HTTP RPC transport the app calls `POST {server}/api/rpc/rune.remote-ui/<method>`
with `{"input": ...}` and the server's Authorization header. Refusals are fixed `refused` errors with
codes `invalid_input`, `allowlist_unavailable`, `allowlist_invalid`, `not_allowlisted`,
`hash_mismatch`, `profile_unavailable`, `not_active`, `bundle_failed`, `bundle_invalid`,
`hash_changed`; outputs contain only plugin-relative paths.

`list` reads only active/trusted plugins via the bridge's read-only discovery and marks
`allowlisted` from the owner file. `bundle` checks input shape and the owner allowlist
(`id:sha256` entries or `mirror-trusted-desktop`), requires the requested hash to equal the current
active/trusted hash, calls the bridge's `packageScripts`, validates the result, and re-runs
discovery afterwards to detect a changed hash. The allowlist is read fresh on every call from
`OPENCODE_REMOTE_COMPANION_ALLOWLIST` or `$XDG_CONFIG_HOME/opencode-remote/companion-allowlist.txt`
(default `~/.config/...`): it must be a regular user-owned, not group/world-writable file, at most
64 KiB/256 entries; missing or invalid files allow nothing.

`appVersion` reads the owner-owned `$XDG_CONFIG_HOME/opencode-remote/app-version.json` (override
`OPENCODE_REMOTE_APP_VERSION`; absolute paths only). The file is at most 4 KiB, must contain only
`versionCode`, `versionName`, `url`, optional `sha256`, and an HTTPS URL without embedded
credentials; otherwise it returns `{available:false}`. Missing/invalid files never leak paths.

### 4.3 Plugin discovery and packaging bridge

`bridge/rune-ui-plugins.ts` mirrors Rune desktop's Linux profile rules without executing plugin code:

- reads the Rune profile directories (`rune-opencode` or suffixed profiles, `RUNE_DIRS_ROOT`
  override) and the read-only SQLite trust/enable state by copying the DB/WAL to a private temporary
  location and checking stability/integrity (files owned by the user, bounded size);
- validates plugin manifests, platform/channel, trusted SHA-256 (hash over `path\0bytes\0` for every
  kept file sorted by path) and enable/shadow rules;
- returns metadata and reasons for skipped folders; it never imports/evaluates plugin code and
  never sends snapshots or rows anywhere.

`bridge/usb-check.ts` compiles the selected plugin's scripts locally using the built
`remote-psbc` compiler (`compiler/src/main.rs`): it accepts only a relative module path, reads the
exact module source from stdin, runs `rune_psychoscript::precompile_module_stripped` and writes
`PSBC` bytecode. The Android client verifies the `PSBC` magic and SHA-256 of every packaged script
before consent/loading.

## 5. Data and storage map

| Data | Location | Protection / notes |
| --- | --- | --- |
| Packaged web build | APK `assets/rune/` | Served from intercepted `https://tauri.localhost`; verified against build staging tree by `embedded/verify.sh` (size/CRC for all assets + SHA-256 for core files). |
| Persistent sign-in map (`opencode-rune.signin`) | WebView localStorage | Sealed AES-GCM under AndroidKeyStore alias `signin-credentials` via `RuneNotify`; legacy plaintext migrated/removed; fail-closed clearing. |
| Remembered primary server URL | WebView localStorage `opencode-rune.server` | URL only. |
| Persistent auth origin hint | WebView localStorage `opencode-rune.auth-origins` | JSON array of server keys. |
| Saved HTTP servers | WebView localStorage `opencode.global.dat:server` | Rune saved-server JSON `list` (address, optional Basic credentials, display name) plus the mobile `primary:{url,name}` rename field. This is Rune's normal Web Storage key, not a Keystore envelope. |
| Other Rune UI state | WebView localStorage / sessionStorage | Settings, tabs, layout, drafts, consent digests (`rune.remote.consent:...`), dismissed update version, renderer choice. |
| Task-watch credentials | SharedPreferences `task-watch` | Only sealed `credentials` envelope (`v1:...`) under AndroidKeyStore alias `task-watch-credentials`; legacy plaintext migrated/removed; failure clears and disables watch. |
| Android signing key | Outside repo (`~/keys/...`) | Not in APK, repo or release assets; losing it prevents signed updates. |
| Plugin bundles / consent | Sent over authenticated HTTPS RPC; accepted digests in Web Storage | Bundle verified by SHA-256/PSBC before consent; consent bound to server+plugin+bundle digest; user can refuse. |
| APK update info | PC owner JSON `~/.config/opencode-remote/app-version.json` | Validated HTTPS URL + version metadata; shown in-app; download opens system browser/installer. |

The APK is non-debuggable in release, disables WebView remote debugging, sets `allowBackup=false`,
and has no file/content URL access. `embedded/verify.sh` checks signature schemes v2/v3, package and
version metadata, permissions, manifest booleans, complete asset inventory/hashes, and the absence
of `evaluateJavascript`.

## 6. Build, verification and tooling

- **Toolchain**: Linux, Git, Bun, JDK 17, Android SDK platform 34 + build-tools 34.0.0, Rust 1.99.1
  with wasm32 target, wasm-bindgen 0.2.129, authenticated `gh` for the verified Rune Web artifact.
- **Fast checks** (`scripts/fast-checks.sh`): Bun test suites for web/companion/bridge, shell
  syntax checks, host credential-vault tests (`embedded/test.sh`), whitespace checks, and
  `scripts/check-rune-patches.sh`.
- **APK verification** (`embedded/verify.sh`): signature/certificate, badging (package, version,
  label, launcher, SDK levels), permissions allowlist, manifest flags, network security config,
  asset inventory (size+CRC for all files, SHA-256 for core files including wasm/snippets/licenses),
  dex string checks (no `evaluateJavascript`, expected bridge symbols and MIME strings).
- **Release packaging**: `RELEASE=1 VERSION_CODE=… VERSION_NAME=… KEYSTORE=… KEY_ALIAS=…
  KEYSTORE_PASS_FILE=… web/build.sh` builds release wasm, signs with the production key, verifies
  the APK and writes `app-version.json` next to the APK for the companion update check.
- **Updating Rune**: `scripts/update-rune.sh <rev>` stashes the patched checkout, checks out the new
  Rune revision, re-applies `web/rune-mobile.patch` and updates `RUNE_REV` in `web/build.sh`; it
  never installs or modifies the desktop Rune app.
- **Diagnostics**: `probe/` builds a minimal WebView diagnostic APK for isolated WebView/WebGPU
  experiments; it is not the production client.

## 7. Operational constraints

- The phone needs network access to an HTTPS OpenCode server; loopback HTTP is only allowed for
  local development/ADB-reverse setups.
- Background task notifications require the watched server to remain reachable from the phone and
  the Android notification permission; task state is derived from server endpoints, not from local
  process tracking.
- Desktop plugins are optional and independently versioned; the Android client only receives bundles
  explicitly allowlisted on the PC and approved on the phone. Speech-to-text/text-to-speech belongs
  to an external plugin.
- The client is distributed beside legacy `ai.opencode.remote` clients as a separate package; data
  is not shared with them, and sign-in/plugins are reviewed on the new client.
