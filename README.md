# opencode rune remote

An independent Android client for OpenCode. Your computer runs the session. Your phone displays Rune Web and sends input over HTTPS. This project is not an official OpenCode release.

**Status: 0.1.7 production release.** The APK installs as `opencode.rune.remote` beside older `ai.opencode.remote` and development clients. It has been tested on a Xiaomi Mi 10 Pro and a Xiaomi 14 Ultra. This release adds the Android local voice bridge for the external `opencode-local-voice` plugin (phone capture and playback, PC-side STT/TTS). Known limitations: further refresh/performance optimization is a waived post-release target (heavy Mi 10 Pro sessions), and speech-to-text/text-to-speech depends on the external `opencode-local-voice` plugin.
See the [architecture and technical reference](docs/ARCHITECTURE.md) for components, internals, security model and build pipeline, the [production readiness plan](docs/PRODUCTION_PLAN.md) for the branch policy, device acceptance matrix, performance gates and release reviews, and the [release checklist and report template](docs/RELEASE_CHECKLIST.md) for release-candidate and production sign-off.

## Screenshots

Screenshots of the packaged Rune Web UI rendered in a phone-sized viewport, captured against an isolated demo server with **fictional data** only (invented projects, conversations and server addresses — no personal data). Click an image to open the full-size PNG.

| Accueil | Session | Serveurs |
| :---: | :---: | :---: |
| [![Accueil — données fictives](docs/screenshots/preview/home.png)](docs/screenshots/home.png) | [![Session — données fictives](docs/screenshots/preview/session.png)](docs/screenshots/session.png) | [![Serveurs — données fictives](docs/screenshots/preview/servers.png)](docs/screenshots/servers.png) |

## Documentation

- [Architecture and technical reference](docs/ARCHITECTURE.md) — Android shell, packaged Rune Web build and patches, server model, companion/plugin flow, storage and security map, build and verification.
- [Embedded Android shell](embedded/README.md) — packaged origin, native bridge, credential vaults, APK build/signing/verification.
- [PC companion](companion/README.md) — `rune.remote-ui` RPC contract, allowlist and bundle flow, update manifest.
- [Plugin discovery bridge](bridge/README.md) — read-only Rune profile discovery and local packaging checks.
- [Production readiness plan](docs/PRODUCTION_PLAN.md), [release checklist](docs/RELEASE_CHECKLIST.md) and release reports [v0.1.7](docs/RELEASES/v0.1.7.md) / [v0.1.6](docs/RELEASES/v0.1.6.md) / [v0.1.5](docs/RELEASES/v0.1.5.md) / [v0.1.4](docs/RELEASES/v0.1.4.md) / [v0.1.3](docs/RELEASES/v0.1.3.md) / [v0.1.2](docs/RELEASES/v0.1.2.md) / [v0.1.1](docs/RELEASES/v0.1.1.md) / [v0.1.0](docs/RELEASES/v0.1.0.md).

## Download v0.1.7

- APK: [opencode-rune-remote-0.1.7.apk](https://github.com/Rwanbt/opencode-remote/releases/download/v0.1.7/opencode-rune-remote-0.1.7.apk)
- SHA-256: `45554553e702185f69586c6261ac0b677bb84289a577b474dfae23100dff6945`
- Package `opencode.rune.remote`, version 0.1.7 (versionCode 1008), Android 8.0+.
- Asks once before trusting all extensions of a mirroring PC. See the [0.1.7 release report](docs/RELEASES/v0.1.7.md).

## Download v0.1.6

- APK: [opencode-rune-remote-0.1.6.apk](https://github.com/Rwanbt/opencode-remote/releases/download/v0.1.6/opencode-rune-remote-0.1.6.apk)
- SHA-256: `554d1f5837335bd56eca2569f344e58736f7bd4904805480267bb9a510d7ba82`
- Package `opencode.rune.remote`, version 0.1.6 (versionCode 1007), Android 8.0+.
- No longer reports unchanged extensions as modified after a slow start. See the [0.1.6 release report](docs/RELEASES/v0.1.6.md).

## Download v0.1.5

- APK: [opencode-rune-remote-0.1.5.apk](https://github.com/Rwanbt/opencode-remote/releases/download/v0.1.5/opencode-rune-remote-0.1.5.apk)
- SHA-256: `adff70defea248420bc4275f28e0b9761a3c63ff55c1105197afa7d0369169a2`
- Package `opencode.rune.remote`, version 0.1.5 (versionCode 1006), Android 8.0+.
- Loads large desktop extensions and no longer reports unchanged ones as modified. See the [0.1.5 release report](docs/RELEASES/v0.1.5.md).

## Download v0.1.4

- APK: [opencode-rune-remote-0.1.4.apk](https://github.com/Rwanbt/opencode-remote/releases/download/v0.1.4/opencode-rune-remote-0.1.4.apk)
- SHA-256: `651240cb3be6624259b241dd17690bed18897640554cee58178031e4b0673822`
- Package `opencode.rune.remote`, version 0.1.4 (versionCode 1005), Android 8.0+.
- Fixes the "session cannot be found" tab created when opening a task notification. See the [0.1.4 release report](docs/RELEASES/v0.1.4.md).

## Download v0.1.3

- APK: [opencode-rune-remote-0.1.3.apk](https://github.com/Rwanbt/opencode-remote/releases/download/v0.1.3/opencode-rune-remote-0.1.3.apk)
- SHA-256: `e53c814326049fce706918e8f0e3392b168e9d5bae670c8cdcd37ee05551c69a`
- Package `opencode.rune.remote`, version 0.1.3 (versionCode 1004), Android 8.0+.
- Fixes a "session cannot be found" tab coming back at every launch, and loads extensions from saved servers when the launch server lacks them. See the [0.1.3 release report](docs/RELEASES/v0.1.3.md).

## Download v0.1.2

- APK: [opencode-rune-remote-0.1.2.apk](https://github.com/Rwanbt/opencode-remote/releases/download/v0.1.2/opencode-rune-remote-0.1.2.apk)
- SHA-256: `d7df7499852dfa1fa70b35f3608d0715edda9f941aef07afe1e9b6a1334c0576`
- Package `opencode.rune.remote`, version 0.1.2 (versionCode 1003), Android 8.0+.
- Signed production build; installs beside older `ai.opencode.remote` clients. Sign in again and review approved desktop plugins. Loads approved desktop extensions from saved HTTPS servers when the launch server is offline; since 0.1.3, also those the launch server does not have. See the [0.1.2 release report](docs/RELEASES/v0.1.2.md) for checks, waivers and known limitations.

## Download v0.1.1

- APK: [opencode-rune-remote-0.1.1.apk](https://github.com/Rwanbt/opencode-remote/releases/download/v0.1.1/opencode-rune-remote-0.1.1.apk)
- SHA-256: `c313cec475f2589b8f1c83d06ceb34373e0ec41e7ecb6312a746afca18767248`
- Package `opencode.rune.remote`, version 0.1.1 (versionCode 1002), Android 8.0+.
- Signed production build; installs beside older `ai.opencode.remote` clients. Sign in again and review approved desktop plugins. See the [0.1.1 release report](docs/RELEASES/v0.1.1.md) for checks, waivers and known limitations.

## Download v0.1.0

- APK: [opencode-rune-remote-0.1.0.apk](https://github.com/Rwanbt/opencode-remote/releases/download/v0.1.0/opencode-rune-remote-0.1.0.apk)
- SHA-256: `b190a63dc1a02113b675525fcf55b43fb647c99e23d9f3ec3fa08f0cde03048d`
- Package `opencode.rune.remote`, version 0.1.0 (versionCode 1001), Android 8.0+.
- Signed production build; installs beside older `ai.opencode.remote` clients. Sign in again and review approved desktop plugins. See the [0.1.0 release report](docs/RELEASES/v0.1.0.md) for checks, waivers and known limitations.

## Build the Android client

Use Linux with Git, Bun, JDK 17, Android SDK platform 34 and build-tools 34.0.0, Rust 1.99.1 with the `wasm32-unknown-unknown` target, and `wasm-bindgen-cli` 0.2.129. Set `ANDROID_HOME` to the SDK directory. Authenticate `gh` to download the pinned Rune Web artifact. The build requires access to the upstream sources and artifact; `prepare-web.sh` checks the archive's SHA-256.

From this repository root, use a fresh sibling checkout dedicated to the mobile build:

```sh
mkdir -p ../builds/rune-dev
git clone https://github.com/anomalyco/opencode-rune.git ../rune-upstream
git -C ../rune-upstream checkout --detach "$(sed -n 's/^RUNE_REV=//p' web/build.sh)"
git -C ../rune-upstream apply "$PWD/web/rune-mobile.patch"
bash web/build.sh
adb install -r embedded/rune-dev.apk
```

The build patches its own Cargo checkout. It does not modify your installed desktop application. See [Android packaging](embedded/README.md) for signing and verification.

## Desktop plugins

See the [companion setup](companion/README.md) and [plugin discovery rules](bridge/README.md). To build the companion's local bytecode compiler:

```sh
cargo build --locked --manifest-path compiler/Cargo.toml --target-dir ../builds/rune-dev/target
```

Only pair with a server you trust. Review plugin permissions and the bundle fingerprint before loading plugins.

## Tests

Run `bun test` for the web, companion and bridge suites. The APK build runs `embedded/verify.sh`. In the patched Rune checkout, run `cargo test --locked -p session-view --lib reconnect_tests` for image retry behavior.

## License

See [LICENSE](LICENSE). Upstream Rune and third-party assets retain their respective licenses.
