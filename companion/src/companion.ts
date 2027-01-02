/**
 * PC companion OpenCode V2 server plugin: three RPC methods, `list`, `bundle` and `appVersion`.
 *
 * `list` exposes only active/trusted Rune UI plugin metadata (no host paths).
 * `bundle` exports a plugin only when its exact `id:sourceHash` pair is in the owner's local
 * allowlist AND that hash is still the current trusted/active hash, before and after packaging.
 *
 * Fail-closed properties:
 * - The caller cannot pass a path, URL, option, file name or raw file request.
 * - No network listener, socket, HTTP client or subprocess is started here; `packageScripts`
 *   is the bridge's existing local compiler helper.
 * - Every refusal is a fixed code/message with no host path, hash or filesystem detail.
 * - Outputs contain only plugin-relative paths.
 */
import {
  discoverExternalUiPlugins,
  type DiscoverExternalUiPluginsOptions,
  type ExternalRuneUiPlugin,
  type ExternalUiPluginsDiscovery,
} from "../../bridge/rune-ui-plugins";
import { packageScripts as defaultPackageScripts } from "../../bridge/usb-check";
import { readAppVersion, resolveAppVersionPath } from "./app-version";
import { readAllowlist, resolveAllowlistPath, type Allowlist } from "./allowlist";
import { createLocalVoiceService, resolveLocalVoiceRoot } from "./voice";
import { LocalVoiceRpc, type VoicePortableDefinition } from "./voice-rpc";
import {
  bundleShapeProblem,
  CompanionRpc,
  PLUGIN_ID_PATTERN,
  SHA256_PATTERN,
  type AppVersionInput,
  type AppVersionOutput,
  type BundleInput,
  type BundleOutput,
  type BundleRefusalCode,
  type ListInput,
  type ListOutput,
  type ListedPlugin,
  type PackageScriptsResult,
  type PortableDefinition,
} from "./rpc";

export const COMPANION_PLUGIN_ID = "rune.remote-ui.companion";

export interface CompanionDeps {
  readonly discover: (options?: DiscoverExternalUiPluginsOptions) => ExternalUiPluginsDiscovery;
  readonly packageScripts: (id: string) => unknown;
  readonly allowlistPath?: string | null;
  readonly appVersionPath?: string | null;
  readonly voiceRoot?: string | null;
  readonly env?: Record<string, string | undefined>;
  readonly homeDir?: string;
}

export type BundleDecision =
  | { readonly ok: true; readonly bundle: PackageScriptsResult }
  | { readonly ok: false; readonly code: BundleRefusalCode };

export interface RefusalContext {
  error(
    type: "refused",
    message: string,
    data: { readonly code: BundleRefusalCode },
  ): unknown;
}

export interface RpcRegistration {
  dispose(): Promise<void> | void;
}

export interface PluginContext {
  readonly rpc: {
    register(
      definition: PortableDefinition | VoicePortableDefinition,
      handlers: Record<string, (...args: any[]) => unknown>,
    ): Promise<RpcRegistration>;
  };
}

export interface CompanionPlugin {
  readonly id: string;
  setup(context: PluginContext): Promise<() => Promise<void> | void>;
}

export const REFUSAL_MESSAGES: Readonly<Record<BundleRefusalCode, string>> = {
  invalid_input: "The bundle request is not valid",
  allowlist_unavailable: "No local export allowlist is configured",
  allowlist_invalid: "The local export allowlist is not valid",
  not_allowlisted: "This plugin is not allowlisted for export",
  hash_mismatch: "The plugin hash does not match the allowlisted or current trusted hash",
  profile_unavailable: "The Rune profile is unavailable",
  not_active: "The plugin is not active and trusted",
  bundle_failed: "The plugin bundle could not be produced",
  bundle_invalid: "The produced plugin bundle is not valid",
  hash_changed: "The plugin changed while it was being bundled",
};

export function resolveDeps(overrides: Partial<CompanionDeps> = {}): CompanionDeps {
  return {
    discover: overrides.discover ?? discoverExternalUiPlugins,
    packageScripts: overrides.packageScripts ?? defaultPackageScripts,
    ...(overrides.allowlistPath !== undefined ? { allowlistPath: overrides.allowlistPath } : {}),
    ...(overrides.appVersionPath !== undefined ? { appVersionPath: overrides.appVersionPath } : {}),
    ...(overrides.voiceRoot !== undefined ? { voiceRoot: overrides.voiceRoot } : {}),
    ...(overrides.env !== undefined ? { env: overrides.env } : {}),
    ...(overrides.homeDir !== undefined ? { homeDir: overrides.homeDir } : {}),
  };
}

function allowlistFor(deps: CompanionDeps): Allowlist {
  const path = resolveAllowlistPath({
    ...(deps.allowlistPath !== undefined ? { allowlistPath: deps.allowlistPath } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
  });
  return readAllowlist(path);
}

function readableDiscovery(discovery: ExternalUiPluginsDiscovery | undefined): boolean {
  return discovery?.database?.readable === true && Array.isArray(discovery.plugins);
}

function listPlugin(plugin: ExternalRuneUiPlugin, allowlist: Allowlist): ListedPlugin {
  return {
    id: plugin.id,
    sourceHash: plugin.hash,
    name: plugin.name,
    version: plugin.version,
    contract: plugin.contract,
    entry: plugin.entry,
    tier: plugin.tier,
    allowlisted: allowlist.valid && (allowlist.mirrorDesktop === true || allowlist.entries.get(plugin.id) === plugin.hash),
    fileCount: plugin.files.length,
  };
}

/** Read-only projection of the bridge discovery. Host paths, warnings and skip details are dropped. */
export function buildList(deps: CompanionDeps): ListOutput {
  let discovery: ExternalUiPluginsDiscovery;
  try {
    discovery = deps.discover();
  } catch {
    return { plugins: [] };
  }
  if (!readableDiscovery(discovery)) return { plugins: [] };
  const allowlist = allowlistFor(deps);
  const trustPolicy =
    allowlist.valid && allowlist.mirrorDesktop === true ? ("owner-mirror" as const) : undefined;
  try {
    return {
      plugins: discovery.plugins.map((plugin) => listPlugin(plugin, allowlist)),
      ...(trustPolicy ? { trustPolicy } : {}),
    };
  } catch {
    return { plugins: [] };
  }
}

function isInput(value: unknown): value is BundleInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return (
    keys.length === 2 &&
    keys.includes("id") &&
    keys.includes("sourceHash") &&
    typeof record.id === "string" &&
    PLUGIN_ID_PATTERN.test(record.id) &&
    typeof record.sourceHash === "string" &&
    SHA256_PATTERN.test(record.sourceHash)
  );
}

function activePlugin(
  discovery: ExternalUiPluginsDiscovery,
  id: string,
): ExternalRuneUiPlugin | undefined {
  return discovery.plugins.find((plugin) => plugin.id === id);
}

/**
 * Decide whether a bundle may be exported. Every check is synchronous and fail-closed; the
 * packageScripts result is returned by identity, unchanged, only after shape and hash checks.
 */
export function buildBundle(input: BundleInput, deps: CompanionDeps): BundleDecision {
  if (!isInput(input)) return { ok: false, code: "invalid_input" };

  const allowlist = allowlistFor(deps);
  if (!allowlist.valid) {
    return { ok: false, code: allowlist.present ? "allowlist_invalid" : "allowlist_unavailable" };
  }
  const allowedHash = allowlist.mirrorDesktop ? input.sourceHash : allowlist.entries.get(input.id);
  if (allowedHash === undefined) return { ok: false, code: "not_allowlisted" };
  if (input.sourceHash !== allowedHash) return { ok: false, code: "hash_mismatch" };

  let discovery: ExternalUiPluginsDiscovery;
  try {
    discovery = deps.discover();
  } catch {
    return { ok: false, code: "profile_unavailable" };
  }
  if (!readableDiscovery(discovery)) return { ok: false, code: "profile_unavailable" };
  const plugin = activePlugin(discovery, input.id);
  if (plugin === undefined) return { ok: false, code: "not_active" };
  if (plugin.hash !== allowedHash) return { ok: false, code: "hash_mismatch" };

  let result: unknown;
  try {
    result = deps.packageScripts(input.id);
  } catch {
    return { ok: false, code: "bundle_failed" };
  }
  if (bundleShapeProblem(result) !== null) return { ok: false, code: "bundle_invalid" };
  const bundle = result as PackageScriptsResult;
  if (
    bundle.id !== input.id ||
    bundle.sourceHash !== allowedHash ||
    bundle.entry !== plugin.entry ||
    bundle.contract !== plugin.contract
  ) {
    return { ok: false, code: "bundle_invalid" };
  }

  // Re-discover after compilation: files or trust could have changed while packaging ran.
  let after: ExternalUiPluginsDiscovery;
  try {
    after = deps.discover();
  } catch {
    return { ok: false, code: "profile_unavailable" };
  }
  if (!readableDiscovery(after)) return { ok: false, code: "profile_unavailable" };
  const current = activePlugin(after, input.id);
  const policy = allowlistFor(deps);
  if (!policy.valid || (!policy.mirrorDesktop && policy.entries.get(input.id) !== allowedHash)) {
    return { ok: false, code: "not_allowlisted" };
  }
  if (current === undefined || current.hash !== allowedHash) {
    return { ok: false, code: "hash_changed" };
  }

  return { ok: true, bundle };
}

export function createHandlers(deps: CompanionDeps) {
  return {
    list: async (_input: ListInput, _context: unknown): Promise<ListOutput> => buildList(deps),
    bundle: async (input: BundleInput, context: RefusalContext): Promise<BundleOutput | unknown> => {
      const decision = buildBundle(input, deps);
      if (decision.ok) return decision.bundle;
      return context.error("refused", REFUSAL_MESSAGES[decision.code], { code: decision.code });
    },
    appVersion: async (_input: AppVersionInput, _context: unknown): Promise<AppVersionOutput> =>
      readAppVersion(
        resolveAppVersionPath({
          ...(deps.appVersionPath !== undefined ? { appVersionPath: deps.appVersionPath } : {}),
          ...(deps.env !== undefined ? { env: deps.env } : {}),
          ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
        }),
      ),
  };
}

export function createCompanionPlugin(overrides: Partial<CompanionDeps> = {}): CompanionPlugin {
  const deps = resolveDeps(overrides);
  return {
    id: COMPANION_PLUGIN_ID,
    async setup(context) {
      const registration = await context.rpc.register(CompanionRpc, createHandlers(deps));
      const voice = createLocalVoiceService({
        root: deps.voiceRoot,
        env: deps.env,
        homeDir: deps.homeDir,
      });
      if (resolveLocalVoiceRoot({
        root: deps.voiceRoot,
        env: deps.env,
        homeDir: deps.homeDir,
      }) === null) {
        voice.dispose();
        return () => registration.dispose();
      }
      let voiceRegistration: RpcRegistration;
      try {
        voiceRegistration = await context.rpc.register(LocalVoiceRpc, voice.handlers);
      } catch (error) {
        voice.dispose();
        await registration.dispose();
        throw error;
      }
      return async () => {
        voice.dispose();
        await voiceRegistration.dispose();
        await registration.dispose();
      };
    },
  };
}

export const CompanionPlugin = createCompanionPlugin();
export default CompanionPlugin;
