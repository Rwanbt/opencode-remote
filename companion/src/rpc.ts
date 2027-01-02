/**
 * The companion RPC between the PC-side OpenCode V2 server plugin and remote clients.
 *
 * Wire contract:
 * - id: `rune.remote-ui`
 * - `list`   input `{}`                     -> `{ plugins: [{ id, sourceHash, ... }] }`
 * - `bundle` input `{ id, sourceHash }`      -> the full `packageScripts(id)` result
 * - `appVersion` input `{}`                 -> `{ available: false }` or
 *   `{ available: true, versionCode, versionName, url, sha256 }` (APK published by the owner)
 *
 * Refusals are returned as the `refused` RPC error with data `{ code }`. Error messages and
 * outputs never contain host filesystem paths.
 *
 * The schema helper and Standard Schema v1 validators mirror
 * `opencode-quota/src/rpc.ts` (OpenCode plugin 2.0.16). This file has no
 * runtime imports, so loading it loads no OpenCode package and no bridge module.
 */

export const COMPANION_RPC_ID = "rune.remote-ui";
export const COMPANION_RPC_VENDOR = "opencode-remote-companion";

export const BUNDLE_REFUSAL_CODES = [
  "invalid_input",
  "allowlist_unavailable",
  "allowlist_invalid",
  "not_allowlisted",
  "hash_mismatch",
  "profile_unavailable",
  "not_active",
  "bundle_failed",
  "bundle_invalid",
  "hash_changed",
] as const;

export type BundleRefusalCode = (typeof BUNDLE_REFUSAL_CODES)[number];

export interface PackagedScript {
  path: string;
  sha256: string;
  bytecode: string;
}

export interface PackagedAsset {
  path: string;
  text: string;
}

/** Structural mirror of the object `../bridge/usb-check.ts packageScripts(id)` returns. */
export interface PackageScriptsResult {
  version: 1;
  id: string;
  contract: string;
  entry: string;
  sourceHash: string;
  manifest: Record<string, unknown>;
  scripts: PackagedScript[];
  assets: PackagedAsset[];
}

export interface ListedPlugin {
  id: string;
  sourceHash: string;
  name: string;
  version: string;
  contract: string;
  entry: string;
  tier: "override" | "user";
  allowlisted: boolean;
  fileCount: number;
}

export type ListInput = Record<string, never>;
export interface ListOutput {
  plugins: ListedPlugin[];
  /** Present when the PC allowlist is mirror-trusted-desktop: the owner exports every active trusted plugin. */
  trustPolicy?: "owner-mirror";
}

export interface BundleInput {
  id: string;
  sourceHash: string;
}

export type BundleOutput = PackageScriptsResult;

export type AppVersionInput = Record<string, never>;
export type AppVersionOutput =
  | { available: false }
  | { available: true; versionCode: number; versionName: string; url: string; sha256: string | null };

/** Minimal structural mirror of `Rpc.PortableDefinition` from `@opencode/plugin@2.0.16`. */
export interface PortableValueSchema {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => { readonly value: unknown } | { readonly issues: ReadonlyArray<{ message: string }> };
  };
}

export interface PortableMethod {
  readonly input: PortableValueSchema;
  readonly output: PortableValueSchema;
  readonly errors?: Readonly<Record<string, PortableValueSchema>>;
}

export interface PortableDefinition {
  readonly id: string;
  readonly events: Readonly<Record<string, never>>;
  readonly methods: Readonly<Record<string, PortableMethod>>;
}

type TypedSchema<T> = PortableValueSchema & {
  readonly "~standard": { readonly types?: { readonly input: T; readonly output: T } };
};

/**
 * A Standard Schema that runs `check` and passes the value through unchanged. OpenCode
 * validates every input and output with it. `types` only carries T for TypeScript; it is
 * absent at runtime.
 */
function schema<T>(check: (value: unknown) => string | null): TypedSchema<T> {
  return {
    "~standard": {
      version: 1,
      vendor: COMPANION_RPC_VENDOR,
      validate: (value) => {
        const issue = check(value);
        return issue ? { issues: [{ message: issue }] } : { value: value as T };
      },
    },
  };
}

export const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const LISTED_PLUGIN_KEYS = [
  "id",
  "sourceHash",
  "name",
  "version",
  "contract",
  "entry",
  "tier",
  "allowlisted",
  "fileCount",
] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPluginId(value: unknown): value is string {
  return typeof value === "string" && PLUGIN_ID_PATTERN.test(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

function isBase64(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(value)
  );
}

/** A plugin-relative path: no absolute root, no drive letter, no backslash, no dot segments. */
export function isRelativePluginPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  if (value.includes("\0") || value.includes("\\")) return false;
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
  return value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

function isJsonSafe(value: unknown, seen: Set<object>, depth: number): boolean {
  if (depth > 32) return false;
  if (value === null) return true;
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (seen.has(value)) return false;
      seen.add(value);
      let ok = true;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (!isJsonSafe(item, seen, depth + 1)) {
            ok = false;
            break;
          }
        }
      } else {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
          ok = false;
        } else {
          for (const item of Object.values(value as Record<string, unknown>)) {
            if (!isJsonSafe(item, seen, depth + 1)) {
              ok = false;
              break;
            }
          }
        }
      }
      seen.delete(value);
      return ok;
    }
    default:
      return false;
  }
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function checkListInput(value: unknown): string | null {
  return isObject(value) && Object.keys(value).length === 0 ? null : "input must be an empty object";
}

function checkBundleInput(value: unknown): string | null {
  if (!isObject(value)) return "input must be an object";
  if (!hasOnlyKeys(value, ["id", "sourceHash"])) return "input must contain only id and sourceHash";
  if (!isPluginId(value.id)) return "id must be a plugin id";
  if (!isSha256(value.sourceHash)) return "sourceHash must be a lowercase SHA-256 hex digest";
  return null;
}

function checkRefusalData(value: unknown): string | null {
  if (!isObject(value)) return "error data must be an object";
  if (!hasOnlyKeys(value, ["code"])) return "error data must contain only code";
  if (
    typeof value.code !== "string" ||
    !(BUNDLE_REFUSAL_CODES as readonly string[]).includes(value.code)
  ) {
    return "code must be a bundle refusal code";
  }
  return null;
}

function checkListedPlugin(value: unknown): string | null {
  if (!isObject(value)) return "plugin must be an object";
  if (
    Object.keys(value).length !== LISTED_PLUGIN_KEYS.length ||
    !hasOnlyKeys(value, LISTED_PLUGIN_KEYS)
  ) {
    return "plugin must contain exactly the listed fields";
  }
  if (!isPluginId(value.id)) return "plugin id is not valid";
  if (!isSha256(value.sourceHash)) return "plugin sourceHash is not valid";
  if (!isNonEmptyString(value.name)) return "plugin name is not valid";
  if (!isNonEmptyString(value.version)) return "plugin version is not valid";
  if (!isNonEmptyString(value.contract)) return "plugin contract is not valid";
  if (!isRelativePluginPath(value.entry)) return "plugin entry must be a relative path";
  if (value.tier !== "override" && value.tier !== "user") return "plugin tier is not valid";
  if (typeof value.allowlisted !== "boolean") return "plugin allowlisted must be a boolean";
  if (
    typeof value.fileCount !== "number" ||
    !Number.isInteger(value.fileCount) ||
    value.fileCount < 0
  ) {
    return "plugin fileCount must be a non-negative integer";
  }
  return null;
}

function checkListOutput(value: unknown): string | null {
  if (!isObject(value)) return "output must be an object";
  if (!hasOnlyKeys(value, ["plugins", "trustPolicy"])) return "output must contain only plugins and an optional trustPolicy";
  if (!Array.isArray(value.plugins)) return "plugins must be an array";
  if (value.trustPolicy !== undefined && value.trustPolicy !== "owner-mirror")
    return 'trustPolicy must be "owner-mirror"';
  for (const plugin of value.plugins) {
    const issue = checkListedPlugin(plugin);
    if (issue) return issue;
  }
  return isJsonSafe(value, new Set(), 0) ? null : "output must be a JSON value";
}

/**
 * Shape check shared by the bundle output schema and the handler's own pre-return validation.
 * It requires only relative plugin paths and JSON-safe values. It does not compare against
 * a requested id/hash or the current discovery; `companion.ts` does that.
 */
export function bundleShapeProblem(value: unknown): string | null {
  if (!isObject(value)) return "output must be an object";
  if (value.version !== 1) return "version must be 1";
  if (!isPluginId(value.id)) return "id must be a plugin id";
  if (!isNonEmptyString(value.contract)) return "contract must be a non-empty string";
  if (!isRelativePluginPath(value.entry)) return "entry must be a relative path";
  if (!isSha256(value.sourceHash)) return "sourceHash must be a lowercase SHA-256 hex digest";
  if (!isObject(value.manifest)) return "manifest must be an object";
  if (value.manifest.id !== value.id) return "manifest.id must equal id";
  if (value.manifest.entry !== undefined && value.manifest.entry !== value.entry) {
    return "manifest.entry must equal entry";
  }
  if (value.manifest.contract !== undefined && value.manifest.contract !== value.contract) {
    return "manifest.contract must equal contract";
  }
  if (value.manifest.app !== undefined && !isRelativePluginPath(value.manifest.app)) {
    return "manifest.app must be a relative path";
  }
  if (!Array.isArray(value.scripts) || value.scripts.length === 0) {
    return "scripts must be a non-empty array";
  }
  const scriptPaths = new Set<string>();
  for (const script of value.scripts) {
    if (!isObject(script)) return "script must be an object";
    if (!hasOnlyKeys(script, ["path", "sha256", "bytecode"])) {
      return "script must contain only path, sha256 and bytecode";
    }
    if (!isRelativePluginPath(script.path)) return "script path must be a relative path";
    if (!isSha256(script.sha256)) return "script sha256 is not valid";
    if (!isBase64(script.bytecode)) return "script bytecode must be base64";
    if (scriptPaths.has(script.path)) return "script paths must be unique";
    scriptPaths.add(script.path);
  }
  if (!scriptPaths.has(value.entry)) return "scripts must include the entry";
  if (!Array.isArray(value.assets)) return "assets must be an array";
  const assetPaths = new Set<string>();
  for (const asset of value.assets) {
    if (!isObject(asset)) return "asset must be an object";
    if (!hasOnlyKeys(asset, ["path", "text"])) return "asset must contain only path and text";
    if (!isRelativePluginPath(asset.path)) return "asset path must be a relative path";
    if (typeof asset.text !== "string") return "asset text must be a string";
    if (assetPaths.has(asset.path)) return "asset paths must be unique";
    assetPaths.add(asset.path);
  }
  return isJsonSafe(value, new Set(), 0) ? null : "output must be a JSON value";
}

/** Only https URLs with no embedded credentials. */
export function isUpdateUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  return url.protocol === "https:";
}

export function appVersionProblem(value: unknown): string | null {
  if (!isObject(value)) return "output must be an object";
  if (value.available === false) {
    return hasOnlyKeys(value, ["available"]) ? null : "unavailable output must contain only available";
  }
  if (value.available !== true) return "available must be a boolean";
  if (!hasOnlyKeys(value, ["available", "versionCode", "versionName", "url", "sha256"]) || Object.keys(value).length !== 5) {
    return "output must contain exactly available, versionCode, versionName, url and sha256";
  }
  if (typeof value.versionCode !== "number" || !Number.isInteger(value.versionCode) || value.versionCode < 1 || value.versionCode > 2100000000) {
    return "versionCode must be a positive integer";
  }
  if (!isNonEmptyString(value.versionName) || value.versionName.length > 64) return "versionName is not valid";
  if (!isUpdateUrl(value.url)) return "url must be an https URL without credentials";
  if (value.sha256 !== null && !isSha256(value.sha256)) return "sha256 must be null or a lowercase SHA-256 hex digest";
  return null;
}

export const CompanionRpc = {
  id: COMPANION_RPC_ID,
  events: {},
  methods: {
    list: {
      input: schema<ListInput>(checkListInput),
      output: schema<ListOutput>(checkListOutput),
    },
    bundle: {
      input: schema<BundleInput>(checkBundleInput),
      output: schema<BundleOutput>(bundleShapeProblem),
      errors: {
        refused: schema<{ code: BundleRefusalCode }>(checkRefusalData),
      },
    },
    appVersion: {
      input: schema<AppVersionInput>(checkListInput),
      output: schema<AppVersionOutput>(appVersionProblem),
    },
  },
} satisfies PortableDefinition;
