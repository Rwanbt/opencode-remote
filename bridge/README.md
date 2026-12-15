# Rune external UI plugin discovery (bridge)

Read-only Bun module that lists the external Rune UI plugins that the upstream Rune desktop host
could load on Linux: valid manifest, supported platform/channel, not disabled, and the
plugin's current files match the SHA-256 recorded as trusted in Rune's `opencode.sqlite`.

## Usage

```ts
import { discoverExternalUiPlugins } from "./rune-ui-plugins";

const result = discoverExternalUiPlugins();
// result.plugins: enabled + trusted plugins (override tier first, then installed)
// result.skipped: why other plugin folders were excluded
// result.warnings / result.paths / result.database: diagnostics
```

`options` accepts explicit `configDir`, `dataDir`, `databasePath`, `appId`, `channel`, `env`,
`homeDir`, and `builtinPluginIds`. Defaults follow upstream Linux paths:
`$XDG_CONFIG_HOME/rune-opencode/plugins-override` and
`$XDG_DATA_HOME/rune-opencode/plugins`, with `$XDG_DATA_HOME/rune-opencode/opencode.sqlite`.
`RUNE_DIRS_ROOT` overrides every folder with `<root>/{config,data}/rune-opencode`.

## Upstream truth mirrored

- Tiers and folders: `apps/desktop/src/plugin_host/runtime/sources.rs`.
- Manifest validation, kept files, and SHA-256: `crates/opencode-plugin-runtime/src/sources.rs`
  (SHA-256 is over `path`, NUL, bytes, NUL for every kept file, sorted by path).
- Trust at launch (`saved == current hash`): `crates/opencode-plugin-runtime/src/machines.rs`.
- Enable/disable, built-in shadowing, reserved `opencode` id, platform/channel filters:
  `apps/desktop/src/plugin_host/runtime/boot.rs` and `boot/later.rs`.
- SQLite tables `plugin(id, enabled)` and `plugin_trust(id, sha256)`:
  `crates/opencode-storage/src/native/schema.rs`.
- Linux XDG and `RUNE_DIRS_ROOT`: `crates/rune-core/src/dirs.rs`.

## Guarantees

- No network listener, socket, or HTTP client.
- The live profile is never opened for writing. A private, temporary tmpfs copy of the database
  and WAL is checked for file stability and SQLite integrity. Only plugin metadata is returned.
  The copy is removed in a finally block. Both files must be owned by this user and <=64 MiB.
- No plugin code is imported, evaluated, or executed; plugin files are only read as UTF-8 text for
  the TOML manifest and hashed as bytes.
- The snapshot may contain private application data. No snapshot or SQL rows are transmitted.

## Limits

- **Profile selection is not automatic.** A stock profile is `rune-opencode`; stable/beta/debug/PR
  builds use suffixed profiles (`rune-opencode.stable`, `.beta`, `.debug`, `.pr-<N>`). Pass
  `appId` or explicit dirs. Only one profile is scanned per call.
- **Running build state is not observable.** `--no-plugins`, `--plugin-dir` (Dev tier, which needs
  no trust and takes precedence over overrides), a `--plugin-dir` preempting an id, and whether the
  app is currently running are not known. A Dev plugin with the same id can shadow what this
  module reports.
- **Built-in id list is a snapshot** of `plugins/` in the upstream source revision. A newer Rune
  build that adds a built-in id must pass `builtinPluginIds`.
- **Local diagnostics only.** An exclusive WAL is supported. A changing, unreadable or incomplete
  profile yields profile_unavailable. File copies cannot authorize remote execution: live trust
  must be enforced by the host at the point of use.
- **No compile/load validation.** A manifest-valid, trusted plugin whose entry script is missing or
  fails to compile is still reported; this module does not run Rune's JS/TS compiler.
- **Symlinks are followed like upstream** (with a cycle guard upstream lacks); a symlinked file
  inside a plugin folder contributes to its trust hash.
- **Linux only.** The path resolver implements XDG/`RUNE_DIRS_ROOT`; it does not inspect Windows or
  macOS profiles.
- **Manifest extras are only partially validated**: the discovery-relevant fields plus the typed
  optional fields are checked; unknown extra TOML keys are ignored as upstream serde does.
## USB transport diagnostic

With the pinned Rust compiler built and adb on PATH, run
`REMOTE_PSBC=/absolute/path/to/remote-psbc bun usb-check.ts opencode-quota`.
This compiles only the selected extension scripts, checking the source hash again before
compilation. The Android shell computes a digest on stdin. It writes no files and neither
installs nor loads the payload into Rune. A matching digest is not runtime compatibility.
