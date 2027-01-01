# OpenCode Remote companion (PC side, OpenCode V2 server plugin)

Exposes **three `rune.remote-ui` RPC methods** for the Rune Android shell, plus an optional
`rune.local-voice` RPC when a local-voice checkout is configured on the PC (see below):

| RPC id | method | input | output |
| --- | --- | --- | --- |
| `rune.remote-ui` | `list` | `{}` (empty object) | `{ plugins: [{ id, sourceHash, name, version, contract, entry, tier, allowlisted, fileCount }] }` |
| `rune.remote-ui` | `bundle` | `{ id, sourceHash }` | the full `packageScripts(id)` result, unchanged (`version, id, contract, entry, sourceHash, manifest, scripts, assets`) |
| `rune.remote-ui` | `appVersion` | `{}` | Update availability and version metadata |

`list` contains only plugins the Rune host would currently load: valid manifest, supported
platform/channel, enabled, trusted, and files matching the recorded SHA-256. Host paths, skipped
folders, warnings and database diagnostics from the bridge are deliberately dropped.

`bundle` returns the bridge's `packageScripts(id)` result directly. It includes compiled
module bytecode, the filtered manifest and plugin assets as produced by the bridge. It never reads
a path supplied by the caller.

## Refusals

A refused `bundle` is an RPC error named `refused` with fixed, path-free data:

```json
{ "type": "refused", "message": "This plugin is not allowlisted for export", "data": { "code": "not_allowlisted" } }
```

Codes: `invalid_input`, `allowlist_unavailable`, `allowlist_invalid`, `not_allowlisted`,
`hash_mismatch`, `profile_unavailable`, `not_active`, `bundle_failed`, `bundle_invalid`,
`hash_changed`.

Input shape failures are rejected by OpenCode with its standard `rpc.invalid_input` error.

## Owner export allowlist

For automatic discovery, set the entire owner file to `mirror-trusted-desktop`.
This exports each active, trusted Web-compatible UI plugin to authenticated clients,
including new plugins and updates. Android asks before loading a new bundle digest.

In mirror mode the `list` output also carries `trustPolicy: "owner-mirror"`. A compatible
paired client (Rune Remote 0.1.7+) skips its per-digest consent dialog for these already
allowlisted, hash- and bytecode-verified bundles and records the same consent digest itself,
so plugin updates no longer require tapping through every prompt. Pinned `id:sha256` mode
sends no policy, so clients keep asking for explicit consent.
For a narrower selection, use explicit `id:sha256` lines instead. The plugin never writes it, and it is
never sent over RPC. Resolution order:

1. `OPENCODE_REMOTE_COMPANION_ALLOWLIST` environment variable (must be an absolute path).
2. `$XDG_CONFIG_HOME/opencode-remote/companion-allowlist.txt`.
3. `$HOME/.config/opencode-remote/companion-allowlist.txt`.

Format, one entry per line; `#` comment lines and blank lines are allowed:

```text
# plugin id : current sourceHash reported by the list RPC
opencode-quota:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

Fail-closed rules: the file is read fresh on each call from one file descriptor; it must be a
regular UTF-8 file owned by the current user, not group- or world-writable (chmod 600), at most 64 KiB and at most 256
entries; in pinned mode every non-comment line must be exactly `id:sha256`; conflicting duplicates invalidate
the whole file. A missing or invalid file allows no exports. An empty file is valid and allows no
exports.

## Bundle flow (fail closed)

1. Input is exactly `{ id, sourceHash }` with a valid plugin id and lowercase SHA-256.
2. The allowlist must be present and valid, contain `id`, and map it to exactly the requested
   `sourceHash`.
3. Current discovery must have a readable profile and the plugin must still be active/trusted
   with `plugin.hash === sourceHash`.
4. `packageScripts(id)` is called.
5. The result is validated: JSON-safe, relative plugin paths only, `id`/artifact `sourceHash`/
   `contract`/`entry` match, entry script present, script and asset shapes valid.
6. Discovery runs again after packaging; a missing plugin or changed hash returns `hash_changed`.

## Registering the plugin (not done by this change)

No active OpenCode config was edited. To try it, register the local module in the V2
`plugins` config array (for example in `opencode.jsonc`):

```jsonc
{
  "plugins": [
    "/path/to/opencode-remote/companion"
  ]
}
```

Then create the allowlist with the `sourceHash` shown by `list` for the
plugin you want to export. A client that already has the definition can call:

```ts
const rpc = client.rpc(CompanionRpc); // definition: id "rune.remote-ui"
const { plugins } = await rpc.list({});
const bundle = await rpc.bundle({ id: plugins[0].id, sourceHash: plugins[0].sourceHash });
```

The server registers this definition under the RPC id `rune.remote-ui`. Over OpenCode's HTTP
RPC transport the Android web client (`web/remote-ui.js`) calls:

```http
POST {server}/api/rpc/rune.remote-ui/list
{ "input": {} }

POST {server}/api/rpc/rune.remote-ui/bundle
{ "input": { "id": "<plugin id>", "sourceHash": "<64 hex>" } }
```

Success responses are HTTP 200 with `{ "output": <output> }`; a refusal is a non-200 response
carrying the `refused` RPC error. The client only needs `id` and `sourceHash` from `list`, then
verifies the `bundle` output itself (`version === 1`, matching `id`/`sourceHash`/`manifest.id`,
an entry script, and `PSBC` bytecode whose SHA-256 matches each `scripts[].sha256`). The plugin
does not start a listener, socket, HTTP client or browser; OpenCode's own server carries the RPC
and its existing authentication/authorization remains the access boundary.

## Guarantees and limits

- No caller-controlled path, URL, option or raw file request exists.
- The companion starts no network listener and spawns no process itself; `bundle` calls the
  bridge's `packageScripts`, which runs the local compiler only after the allowlist/hash gates
  pass.
- Outputs contain plugin-relative paths only; refusals contain no path, hash or filesystem detail.
- `list` is read-only metadata for active/trusted plugins; it does reveal plugin ids, names,
  versions, entries and current hashes to a caller allowed to use the OpenCode RPC.
- `packageScripts` is synchronous and uses the bridge's default Rune profile resolution. A plugin
  under a non-default suffixed profile is not discovered by this default path; the same profile
  must be used by the bridge discovery and packaging.
- The bridge's live trust check and the final re-discovery narrow the race window but cannot
  prove the plugin stays unchanged after the RPC returns; the host still enforces trust at use.

## Local voice bridge (`rune.local-voice`, optional)

When the owner configures an `opencode-local-voice` checkout, the companion also registers
RPC id `rune.local-voice`. Audio is captured and played on the authenticated client device
(the Rune Android WebView); only inference runs on the PC. The host never opens the PC
microphone and never sends audio to any external service.

| method | input | output |
| --- | --- | --- |
| `status` | `{}` | `{ available, stt, tts, languages, ttsLanguages }` (no paths) |
| `sttStart` | `{ language: "fr" \| "en" \| "es" }` | `{ sessionId }` |
| `sttChunk` | `{ sessionId, seq, pcmBase64 }` | `{ partial, unavailable }` |
| `sttStop` | `{ sessionId }` | `{ text }` |
| `sttCancel` | `{ sessionId }` | `{}` |
| `transcribe` | `{ language, pcmBase64 }` | `{ text }` |
| `tts` | `{ text, language, voice, speed, threads }` | `{ frames: [{ wav, seconds }], seconds }` |

`sttStart` starts one `companion/voice_stt.py` helper per dictation session. PCM16 mono
16 kHz chunks (one-second frames, at most 60 s total) feed the same native Cactus streaming engine
as the desktop lab for provisional transcripts; `sttStop` runs the authoritative batch
decoder on the complete phone recording. `tts` keeps one warm `lab/tts.py --worker` process
and returns progressive WAV frames that the phone plays locally through its `Audio`
service. TTS supports French and Spanish with the lab's fixed voice catalog; STT supports
French, English and Spanish.

Owner configuration (absolute path required; callers cannot pass paths, programs or
arguments):

1. `OPENCODE_REMOTE_LOCAL_VOICE_ROOT=/absolute/path/to/opencode-local-voice`.
2. Or `$XDG_CONFIG_HOME/opencode-remote/local-voice.json` (default
   `~/.config/opencode-remote/local-voice.json`) containing only `{ "root": "/absolute/path" }`.

Fail-closed rules: missing/invalid/relative root leaves the RPC unregistered or reports
`available: false`; missing model/native assets report `voice_unavailable`; input shapes,
chunk counts, session count (2), audio bytes (1,920,000), text length (4,000), frame count
(256) and output bytes (32 MiB) are bounded; child programs are fixed relative to the root
and spawned without a shell; errors and outputs never contain host paths. All refusals are
the `refused` RPC error with a fixed code from `invalid_input`, `invalid_session`,
`too_large`, `voice_unavailable`, `voice_busy`, `inference_failed` or `timeout`.
The plugin installation/privacy terms of the lab prototype still apply; this bridge is
explicitly designed for the owner's paired client over the existing authenticated OpenCode
RPC transport.

## Source and tests

- `src/rpc.ts`: Standard Schema v1 definition, validators and relative-path checks.
- `src/voice-rpc.ts`, `src/voice.ts`, `voice_stt.py`: optional local-voice RPC,
  bounded host bridge and streaming helper.
- `src/allowlist.ts`: owner allowlist parsing and descriptor-based reading.
- `src/companion.ts`: `list`/`bundle` decision logic, RPC handlers and plugin factory.
- `src/index.ts`: default plugin export.
- `tests/`: Bun tests.

```sh
cd /path/to/opencode-remote/companion
bun test
```

## `appVersion` (update check)

Input `{}`. Output `{ available: false }` or
`{ available: true, versionCode, versionName, url, sha256 }` read from the owner file
`$XDG_CONFIG_HOME/opencode-remote/app-version.json` (default `~/.config/...`, override
`OPENCODE_REMOTE_APP_VERSION`, absolute path). Fail-closed: missing/invalid/>4 KiB file, unknown
keys, non-https URL or URL with credentials → `{ available: false }`; no path is ever returned.
`embedded/build.sh` with `RELEASE=1` generates the file (fill `url`).

### App-side integration (to do in embedded/src + web/remote-ui.js)

1. Expose the installed version to JS: e.g. the Java bridge returns
   `PackageInfo.getLongVersionCode()`/`versionName` (or inject `window.__runeRemoteApp = {versionCode, versionName}`).
2. After pairing (same place `list` is called), call `rune.remote-ui`.`appVersion` with `{}`;
   ignore errors (older companions don't have the method → treat as no update).
3. If `available && versionCode > installed.versionCode` and the user has not dismissed that
   versionCode (localStorage `runeRemote.dismissedUpdate`), show a banner
   "Mise à jour disponible : <versionName>" with buttons *Télécharger* (open `url` via
   `Intent.ACTION_VIEW`, i.e. the system browser; the APK then installs through the normal
   Android installer, which enforces the same signing key) and *Plus tard*.
4. Optionally display `sha256` in the banner details so the user can compare. Check at most once
   per app start / per 24 h.
