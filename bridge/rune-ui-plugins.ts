/**
 * Read-only discovery of external Rune UI plugins that the Rune desktop host would actually
 * load on Linux: a valid plugin folder in `plugins-override/` or `<data>/plugins`, whose id is
 * not disabled in `opencode.sqlite`, and whose current files match the SHA-256 the user trusted.
 *
 * This module never starts a listener, never writes the database, never reads credentials, and
 * never imports or executes plugin code. It only reads the plugin folders and two SQLite tables
 * read-only, then mirrors the upstream host's trust/enabled/eligibility rules.
 *
 * Upstream truth (rune-upstream @ dev):
 * - `apps/desktop/src/plugin_host/runtime/sources.rs:165-207` (tiers, folders, hashing)
 * - `crates/opencode-plugin-runtime/src/sources.rs:77-101,123-175,386-416,502-515`
 *   (manifest validation, scan/read, kept files, content hash)
 * - `crates/opencode-plugin-runtime/src/machines.rs:202-239` (trust at launch)
 * - `apps/desktop/src/plugin_host/runtime/boot.rs:644-673` (id/shadow/platform/disable/trust)
 * - `crates/opencode-storage/src/native/schema.rs:78-79` (`plugin`, `plugin_trust`)
 * - `crates/rune-core/src/dirs.rs:429-445` (Linux XDG folders)
 */

import { inspectProfile } from "./profile-snapshot";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** The app id Rune resolves through `dirs::app()` when no channel suffix applies. */
const APP_ID = "rune-opencode";

/** `crates/opencode-plugin-spec/src/generated/registry.rs`: CONTRACT_MAJOR/MINOR. */
const HOST_CONTRACT_MAJOR = 1;
const HOST_CONTRACT_MINOR = 19;

/**
 * Built-in plugin ids carried by the upstream Rune binary at the source revision this module was
 * written against (`plugins/<id>/plugin.toml`). Upstream refuses an installed (User tier) plugin
 * whose id collides with one of these; an override is allowed to replace a built-in.
 *
 * This is a snapshot: a newer Rune build with a new built-in id should pass
 * `builtinPluginIds` explicitly. The host exposes no filesystem inventory of its embedded ids.
 */
export const BUILTIN_PLUGIN_IDS: readonly string[] = [
  "browser",
  "btw",
  "context",
  "debug",
  "details",
  "file",
  "goal",
  "microsoft-office",
  "pairing",
  "review",
  "rune-ui",
  "sources",
  "ssh",
  "terminal",
  "updater",
  "usage",
  "wsl",
];

export type PluginTier = "override" | "user";
export type PluginChannel = "local" | "dev" | "beta" | "prod";
export type PluginPlatform = "windows" | "macos" | "linux" | "web";

export type PluginSkipReason =
  | "manifest_invalid"
  | "duplicate_id"
  | "reserved_id"
  | "shadows_builtin"
  | "unsupported_platform"
  | "unsupported_channel"
  | "disabled"
  | "profile_unavailable"
  | "untrusted"
  | "files_changed";

export interface DiscoverExternalUiPluginsOptions {
  /** Defaults to the Linux XDG config folder for the app id below. */
  configDir?: string;
  /** Defaults to the Linux XDG data folder for the app id below. */
  dataDir?: string;
  /** Defaults to `<dataDir>/opencode.sqlite`. */
  databasePath?: string;
  /** Defaults to `$HOME`; used only to resolve XDG fallbacks. */
  homeDir?: string;
  /** Defaults to `process.env`; only HOME, XDG_* , RUNE_DIRS_ROOT and the build channel are read. */
  env?: Record<string, string | undefined>;
  /**
   * Defaults to `rune-opencode`. Stable/beta/debug/PR builds keep suffixed profiles; pass the
   * id of the profile whose plugins should be discovered.
   */
  appId?: string;
  /**
   * The build channel used by a manifest's `channels = [...]` filter. Accepts the upstream build
   * names (`stable`, `prod`, `latest`, `beta`, `dev`) or the contract names
   * (`prod`, `beta`, `dev`, `local`). Defaults to `OPENCODE_RUNE_BUILD_CHANNEL` when present,
   * then infers beta/prod from the app id suffix, then `local`.
   */
  channel?: string;
  /** Override the built-in id snapshot above. */
  builtinPluginIds?: Iterable<string>;
}

export interface RuneLinuxPaths {
  appId: string;
  rooted: boolean;
  configDir: string | null;
  dataDir: string | null;
  overridePluginsDir: string | null;
  userPluginsDir: string | null;
  databasePath: string | null;
}

export interface ExternalRuneUiPlugin {
  id: string;
  name: string;
  version: string;
  description?: string;
  contract: string;
  entry: string;
  app?: string;
  os: PluginPlatform[];
  channels: PluginChannel[];
  dir: string;
  folder: string;
  manifestPath: string;
  tier: PluginTier;
  /** SHA-256 over the kept files, in the same format as `plugin_trust.sha256`. */
  hash: string;
  /** Paths relative to `dir`, sorted as the upstream host reads them. */
  files: string[];
}

export interface SkippedExternalRuneUiPlugin {
  id: string;
  folder: string;
  dir: string;
  tier: PluginTier;
  reason: PluginSkipReason;
  detail?: string;
}

export interface ExternalUiPluginsDiscovery {
  plugins: ExternalRuneUiPlugin[];
  skipped: SkippedExternalRuneUiPlugin[];
  warnings: string[];
  paths: RuneLinuxPaths;
  channel: PluginChannel;
  database: { path: string | null; readable: boolean };
}

interface Manifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  contract: string;
  entry: string;
  app?: string;
  os: PluginPlatform[];
  channels: PluginChannel[];
}

interface PluginFile {
  path: string;
  text: string;
  bytes: Buffer;
}

interface Candidate {
  tier: PluginTier;
  folder: string;
  dir: string;
  files: PluginFile[];
  hash: string;
  effectiveId: string;
  manifest?: Manifest;
  error?: string;
}

interface PluginRecords {
  overrides: Map<string, boolean>;
  trusted: Map<string, string>;
  warnings: string[];
  readable: boolean;
}

class ManifestError extends Error {}

const PLATFORMS = new Set<string>(["windows", "macos", "linux", "web"]);
const CHANNELS = new Set<string>(["local", "dev", "beta", "prod"]);

/** Main entry point: returns only plugins the upstream host would run, plus why others did not. */
export function discoverExternalUiPlugins(
  options: DiscoverExternalUiPluginsOptions = {},
): ExternalUiPluginsDiscovery {
  const env = options.env ?? process.env;
  const paths = resolveRuneLinuxPaths(options);
  const records = readPluginRecords(paths.databasePath);
  const channel = resolveChannel(options, env, paths.appId);
  const builtinIds = new Set(options.builtinPluginIds ?? BUILTIN_PLUGIN_IDS);

  const plugins: ExternalRuneUiPlugin[] = [];
  const skipped: SkippedExternalRuneUiPlugin[] = [];
  const seen = new Set<string>();

  // Highest tier first, exactly as `sources::folders()`: overrides, then installed plugins.
  const candidates = [
    ...scanTier("override", paths.overridePluginsDir),
    ...scanTier("user", paths.userPluginsDir),
  ];

  for (const candidate of candidates) {
    const id = candidate.effectiveId;
    const skip = (reason: PluginSkipReason, detail?: string) => {
      skipped.push({
        id,
        folder: candidate.folder,
        dir: candidate.dir,
        tier: candidate.tier,
        reason,
        ...(detail === undefined ? {} : { detail }),
      });
    };

    // Seen before eligibility checks: a disabled/untrusted override still owns its id, as in
    // `boot/later.rs` / `adopt_pipelined`.
    if (seen.has(id)) {
      skip("duplicate_id");
      continue;
    }
    seen.add(id);

    if (candidate.error !== undefined) {
      skip("manifest_invalid", candidate.error);
      continue;
    }
    const manifest = candidate.manifest;
    if (manifest === undefined) {
      skip("manifest_invalid", "plugin.toml produced no manifest");
      continue;
    }

    if (id === "opencode") {
      skip("reserved_id");
      continue;
    }
    if (candidate.tier === "user" && builtinIds.has(id)) {
      skip("shadows_builtin");
      continue;
    }
    if (manifest.os.length > 0 && !manifest.os.includes("linux")) {
      skip("unsupported_platform", `targets ${manifest.os.join(", ")}, not linux`);
      continue;
    }
    if (manifest.channels.length > 0 && !manifest.channels.includes(channel)) {
      skip("unsupported_channel", `targets ${manifest.channels.join(", ")}, not ${channel}`);
      continue;
    }
    if (!records.readable) {
      skip("profile_unavailable");
      continue;
    }
    if (records.overrides.get(id) === false) {
      skip("disabled");
      continue;
    }
    const trustedHash = records.trusted.get(id);
    if (trustedHash === undefined) {
      skip("untrusted");
      continue;
    }
    if (trustedHash !== candidate.hash) {
      skip("files_changed");
      continue;
    }

    plugins.push({
      id,
      name: manifest.name,
      version: manifest.version,
      ...(manifest.description === undefined ? {} : { description: manifest.description }),
      contract: manifest.contract,
      entry: manifest.entry,
      ...(manifest.app === undefined ? {} : { app: manifest.app }),
      os: [...manifest.os],
      channels: [...manifest.channels],
      dir: candidate.dir,
      folder: candidate.folder,
      manifestPath: join(candidate.dir, "plugin.toml"),
      tier: candidate.tier,
      hash: candidate.hash,
      files: candidate.files.map((file) => file.path),
    });
  }

  return {
    plugins,
    skipped,
    warnings: [...records.warnings],
    paths,
    channel,
    database: { path: paths.databasePath, readable: records.readable },
  };
}

/** Resolve the Linux Rune profile folders the same way `rune_core::dirs::AppDirs` does. */
export function resolveRuneLinuxPaths(
  options: DiscoverExternalUiPluginsOptions = {},
): RuneLinuxPaths {
  const env = options.env ?? process.env;
  const home = firstNonEmpty(options.homeDir, env.HOME);
  const root = firstNonEmpty(env.RUNE_DIRS_ROOT);
  const rooted = root !== undefined;
  const appId = rooted ? APP_ID : firstNonEmpty(options.appId) ?? APP_ID;

  const configBase = rooted
    ? join(root, "config")
    : xdgBase(env.XDG_CONFIG_HOME, home, [".config"]);
  const dataBase = rooted
    ? join(root, "data")
    : xdgBase(env.XDG_DATA_HOME, home, [".local", "share"]);

  const configDir = options.configDir ?? (configBase === null ? null : join(configBase, appId));
  const dataDir = options.dataDir ?? (dataBase === null ? null : join(dataBase, appId));
  const databasePath =
    options.databasePath ?? (dataDir === null ? null : join(dataDir, "opencode.sqlite"));

  return {
    appId,
    rooted,
    configDir,
    dataDir,
    overridePluginsDir: configDir === null ? null : join(configDir, "plugins-override"),
    userPluginsDir: dataDir === null ? null : join(dataDir, "plugins"),
    databasePath,
  };
}

function resolveChannel(
  options: DiscoverExternalUiPluginsOptions,
  env: Record<string, string | undefined>,
  appId: string,
): PluginChannel {
  if (options.channel !== undefined) return mapBuildChannel(options.channel);
  const fromEnv = firstNonEmpty(env.OPENCODE_RUNE_BUILD_CHANNEL);
  if (fromEnv !== undefined) return mapBuildChannel(fromEnv);
  if (appId.endsWith(".beta")) return "beta";
  if (appId.endsWith(".stable")) return "prod";
  return "local";
}

function mapBuildChannel(raw: string): PluginChannel {
  switch (raw) {
    case "stable":
    case "prod":
    case "latest":
      return "prod";
    case "beta":
      return "beta";
    case "dev":
      return "dev";
    default:
      return "local";
  }
}

function xdgBase(
  value: string | undefined,
  home: string | undefined,
  fallback: readonly string[],
): string | null {
  if (value !== undefined && value.length > 0 && isAbsolute(value)) return value;
  if (home === undefined) return null;
  return fallback.reduce((path, part) => join(path, part), home);
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (value !== undefined && value.length > 0) return value;
  }
  return undefined;
}

function readPluginRecords(databasePath: string | null): PluginRecords {
  const overrides = new Map<string, boolean>();
  const trusted = new Map<string, string>();
  const warnings: string[] = [];
  let readable = false;

  if (databasePath === null) {
    warnings.push("Rune's opencode.sqlite path could not be resolved");
    return { overrides, trusted, warnings, readable };
  }
  if (!existsSync(databasePath)) {
    warnings.push(`Rune's database was not found: ${databasePath}`);
    return { overrides, trusted, warnings, readable };
  }

  const query = (db: Database) => {
    const tables = new Set(
      (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: unknown;
      }>).map((row) => String(row.name)),
    );

    if (tables.has("plugin")) {
      for (const row of db.query("SELECT id, enabled FROM plugin").all() as Array<{
        id: unknown;
        enabled: unknown;
      }>) {
        if (typeof row.id === "string") overrides.set(row.id, Number(row.enabled) !== 0);
      }
    } else {
      warnings.push(`Rune's database has no plugin table: ${databasePath}`);
    }

    if (tables.has("plugin_trust")) {
      for (const row of db.query("SELECT id, sha256 FROM plugin_trust").all() as Array<{
        id: unknown;
        sha256: unknown;
      }>) {
        if (typeof row.id === "string" && typeof row.sha256 === "string") {
          trusted.set(row.id, row.sha256);
        }
      }
    } else {
      warnings.push(`Rune's database has no plugin_trust table: ${databasePath}`);
    }
  };
  try {
    inspectProfile(databasePath, query);
    readable = warnings.length === 0;
  } catch (error) {
    warnings.push(`Rune profile unavailable: ${errorMessage(error)}`);
  }
  return { overrides, trusted, warnings, readable };
}

function scanTier(tier: PluginTier, dir: string | null): Candidate[] {
  if (dir === null) return [];

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const folders: Array<{ folder: string; path: string }> = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    try {
      // Upstream filters on `path.join("plugin.toml").is_file()`, following symlinks.
      if (!statSync(join(path, "plugin.toml")).isFile()) continue;
    } catch {
      continue;
    }
    folders.push({ folder: entry.name, path });
  }
  folders.sort((a, b) => compareBytes(a.path, b.path));

  const out: Candidate[] = [];
  for (const { folder, path } of folders) {
    const candidate = readCandidate(tier, folder, path);
    if (candidate !== null) out.push(candidate);
  }
  return out;
}

function readCandidate(tier: PluginTier, folder: string, dir: string): Candidate | null {
  const files = readPluginFiles(dir);
  const manifestFile = files.find((file) => file.path === "plugin.toml");
  if (manifestFile === undefined) return null;

  const hash = contentHash(files);
  const parsed = parseManifest(manifestFile.text);
  if (!parsed.ok) {
    return { tier, folder, dir, files, hash, effectiveId: folder, error: parsed.error };
  }
  return {
    tier,
    folder,
    dir,
    files,
    hash,
    effectiveId: parsed.manifest.id,
    manifest: parsed.manifest,
  };
}

function readPluginFiles(root: string): PluginFile[] {
  const out: PluginFile[] = [];
  // `ignoreBOM: true` keeps a leading U+FEFF in the decoded text, matching Rust `read_to_string`.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const rootReal = safeRealpath(root);

  const walk = (dir: string, relDir: string, ancestors: Set<string>): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relDir.length === 0 ? entry.name : `${relDir}/${entry.name}`;
      let targetIsDir = entry.isDirectory();
      let targetIsFile = entry.isFile();

      if (!targetIsDir && entry.isSymbolicLink()) {
        try {
          const target = statSync(full);
          targetIsDir = target.isDirectory();
          targetIsFile = target.isFile();
        } catch {
          continue;
        }
      }

      if (targetIsDir) {
        const real = safeRealpath(full);
        // Upstream follows directory symlinks. Guard against a cycle (which upstream does not),
        // so a hostile folder cannot hang discovery.
        if (real !== null && ancestors.has(real)) continue;
        const next = new Set(ancestors);
        if (real !== null) next.add(real);
        walk(full, rel, next);
        continue;
      }

      // Only regular files (including symlinks to regular files) are read. This also avoids
      // blocking on FIFOs, a safety difference from upstream's `read_to_string`.
      if (!targetIsFile || !kept(rel)) continue;

      let bytes: Buffer;
      try {
        bytes = readFileSync(full);
      } catch {
        continue;
      }

      let text: string;
      try {
        // Rust's `read_to_string` rejects invalid UTF-8; a replacement-decoding read would
        // produce a different SHA-256, so this must be fatal.
        text = decoder.decode(bytes);
      } catch {
        continue;
      }

      out.push({ path: rel, text, bytes });
    }
  };

  walk(root, "", new Set(rootReal === null ? [] : [rootReal]));
  out.sort((a, b) => compareBytes(a.path, b.path));
  return out;
}

/** `crates/opencode-plugin-runtime/src/sources.rs::kept`. */
function kept(rel: string): boolean {
  const parts = rel.split("/");
  const name = parts.pop();
  if (name === undefined) return false;
  if (parts.some((part) => part.startsWith("."))) return false;
  const under = (dir: string, ext: string) =>
    parts[parts.length - 1] === dir && name.endsWith(ext);
  return (
    isScript(name) ||
    name === "plugin.toml" ||
    name.endsWith(".json") ||
    under("icons", ".svg")
  );
}

function isScript(path: string): boolean {
  return (
    path.endsWith(".js") ||
    path.endsWith(".jsx") ||
    path.endsWith(".tsx") ||
    (path.endsWith(".ts") && !path.endsWith(".d.ts"))
  );
}

/** `sources.rs::content_hash`: SHA-256 of path NUL bytes NUL for every kept file, in order. */
function contentHash(files: readonly PluginFile[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(Buffer.from(file.path, "utf8"));
    hash.update(NUL);
    hash.update(file.bytes);
    hash.update(NUL);
  }
  return hash.digest("hex");
}

const NUL = Uint8Array.of(0);

function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function safeRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

type ManifestParse = { ok: true; manifest: Manifest } | { ok: false; error: string };

/** Parse and validate `plugin.toml`, mirroring `opencode_plugin_runtime::sources::parse`. */
function parseManifest(source: string): ManifestParse {
  try {
    let raw: unknown;
    try {
      raw = Bun.TOML.parse(source);
    } catch (error) {
      throw new ManifestError(`plugin.toml: ${errorMessage(error)}`);
    }
    if (!isRecord(raw)) throw new ManifestError("plugin.toml: expected a table");

    const requiredString = (key: string): string => {
      const value = raw[key];
      if (typeof value !== "string") throw new ManifestError(`\`${key}\` must be a string`);
      return value;
    };
    const optionalString = (key: string): string | undefined => {
      const value = raw[key];
      if (value === undefined) return undefined;
      if (typeof value !== "string") throw new ManifestError(`\`${key}\` must be a string`);
      return value;
    };
    const stringArray = (
      key: string,
      allowed?: ReadonlySet<string>,
    ): string[] => {
      const value = raw[key];
      if (value === undefined) return [];
      if (!Array.isArray(value)) {
        throw new ManifestError(`\`${key}\` must be an array of strings`);
      }
      return value.map((item, index) => {
        if (typeof item !== "string") {
          throw new ManifestError(`\`${key}[${index}]\` must be a string`);
        }
        if (allowed !== undefined && !allowed.has(item)) {
          throw new ManifestError(`\`${key}[${index}]\`: unknown value ${JSON.stringify(item)}`);
        }
        return item;
      });
    };

    const id = requiredString("id");
    const name = requiredString("name");
    const version = requiredString("version");
    const contract = requiredString("contract");
    const description = optionalString("description");
    const entry = optionalString("entry") ?? "init.js";
    const app = optionalString("app");
    const os = stringArray("os", PLATFORMS) as PluginPlatform[];
    const channels = stringArray("channels", CHANNELS) as PluginChannel[];

    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) {
      throw new ManifestError(
        "`id` must be lowercase letters, digits and hyphens, starting with a letter (max 64 bytes)",
      );
    }

    const parsedContract = parseContract(contract);
    if (parsedContract === null) {
      throw new ManifestError(`\`contract\` must be MAJOR.MINOR (got ${JSON.stringify(contract)})`);
    }
    if (parsedContract.major !== HOST_CONTRACT_MAJOR) {
      throw new ManifestError(
        `targets contract ${contract}; this app implements ${HOST_CONTRACT_MAJOR}.${HOST_CONTRACT_MINOR}`,
      );
    }

    for (const path of [entry, app]) {
      if (path === undefined) continue;
      if (path.includes("..") || path.startsWith("/") || path.startsWith("\\")) {
        throw new ManifestError(`\`${path}\` must be a path inside the plugin folder`);
      }
    }

    // Extra typed fields the upstream manifest declares. They are not needed for discovery,
    // but a malformed one makes the upstream parse fail and therefore must fail here too.
    optionalString("homepage");
    optionalString("license");
    stringArray("authors");
    if (raw.stores !== undefined) {
      if (!Array.isArray(raw.stores)) throw new ManifestError("`stores` must be an array");
      for (const [index, store] of raw.stores.entries()) {
        if (!isRecord(store)) throw new ManifestError(`\`stores[${index}]\` must be a table`);
        if (typeof store.name !== "string") {
          throw new ManifestError(`\`stores[${index}].name\` must be a string`);
        }
        if (store.scope !== undefined && store.scope !== "global" && store.scope !== "session") {
          throw new ManifestError(`\`stores[${index}].scope\`: unknown value`);
        }
      }
    }
    if (raw.settings_search !== undefined) {
      if (!Array.isArray(raw.settings_search)) {
        throw new ManifestError("`settings_search` must be an array");
      }
      for (const [index, item] of raw.settings_search.entries()) {
        if (!isRecord(item)) {
          throw new ManifestError(`\`settings_search[${index}]\` must be a table`);
        }
        for (const key of ["id", "page", "title"] as const) {
          if (typeof item[key] !== "string") {
            throw new ManifestError(`\`settings_search[${index}].${key}\` must be a string`);
          }
        }
        for (const key of ["description", "keywords"] as const) {
          if (item[key] !== undefined && typeof item[key] !== "string") {
            throw new ManifestError(`\`settings_search[${index}].${key}\` must be a string`);
          }
        }
      }
    }

    return {
      ok: true,
      manifest: {
        id,
        name,
        version,
        ...(description === undefined ? {} : { description }),
        contract,
        entry,
        ...(app === undefined ? {} : { app }),
        os,
        channels,
      },
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function parseContract(source: string): { major: number; minor: number } | null {
  const trimmed = source.trim();
  const dot = trimmed.indexOf(".");
  if (dot < 0) return null;
  const majorText = trimmed.slice(0, dot);
  const minorText = trimmed.slice(dot + 1);
  if (!/^[0-9]+$/.test(majorText) || !/^[0-9]+$/.test(minorText)) return null;
  const major = Number(majorText);
  const minor = Number(minorText);
  if (major > 0xffff || minor > 0xffff) return null;
  return { major, minor };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export function verifiedPayload(plugin: ExternalRuneUiPlugin) {
  const files = readPluginFiles(plugin.dir);
  if (contentHash(files) !== plugin.hash) throw new Error("Plugin changed after discovery");
  const source = files.find(file => file.path === "plugin.toml");
  if (!source) throw new Error("Missing manifest");
  const raw = Bun.TOML.parse(source.text);
  const fields = ["id", "name", "version", "contract", "description", "entry", "app",
    "os", "channels", "authors", "homepage", "license", "stores", "settings_search"];
  const manifest = Object.fromEntries(fields.filter(key => Object.hasOwn(raw, key)).map(key => [key, raw[key]]));
  const scripts = files.filter(file => isScript(file.path));
  const assets = files.filter(file => file.path.endsWith(".json") || file.path.endsWith(".svg"))
    .map(({path, text}) => ({path, text}));
  return { manifest, scripts, assets };
}
