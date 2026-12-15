/**
 * Owner-published APK version for the `appVersion` RPC.
 *
 * The owner drops a small JSON file on the PC (default
 * `$XDG_CONFIG_HOME/opencode-remote/app-version.json`, override with
 * `OPENCODE_REMOTE_APP_VERSION`, absolute path only):
 *
 *   { "versionCode": 3, "versionName": "0.3.0", "url": "https://…/rune-remote-0.3.0.apk",
 *     "sha256": "<64 hex, optional>" }
 *
 * The app compares `versionCode` with its own and shows an "update available" banner linking to
 * `url`. Missing or invalid file -> `{ available: false }` (fail-closed, no path leaked).
 */
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { appVersionProblem, type AppVersionOutput } from "./rpc";

export const APP_VERSION_ENV = "OPENCODE_REMOTE_APP_VERSION";
const MAX_BYTES = 4096;

export interface ResolveAppVersionOptions {
  readonly appVersionPath?: string | null;
  readonly env?: Record<string, string | undefined>;
  readonly homeDir?: string;
}

export function resolveAppVersionPath(options: ResolveAppVersionOptions = {}): string | null {
  const env = options.env ?? process.env;
  if (options.appVersionPath !== undefined) {
    return options.appVersionPath !== null && isAbsolute(options.appVersionPath) ? options.appVersionPath : null;
  }
  const fromEnv = env[APP_VERSION_ENV];
  if (fromEnv !== undefined) return fromEnv.length > 0 && isAbsolute(fromEnv) ? fromEnv : null;
  const configHome =
    env.XDG_CONFIG_HOME !== undefined && isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : (() => {
          const home = options.homeDir ?? env.HOME;
          return home !== undefined && home.length > 0 ? join(home, ".config") : null;
        })();
  return configHome === null ? null : join(configHome, "opencode-remote", "app-version.json");
}

export function parseAppVersion(text: string): AppVersionOutput {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { available: false };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { available: false };
  const r = raw as Record<string, unknown>;
  const allowed = new Set(["versionCode", "versionName", "url", "sha256"]);
  if (!Object.keys(r).every((key) => allowed.has(key))) return { available: false };
  const out = {
    available: true as const,
    versionCode: r.versionCode,
    versionName: r.versionName,
    url: r.url,
    sha256: r.sha256 ?? null,
  };
  return appVersionProblem(out) === null ? (out as AppVersionOutput) : { available: false };
}

export function readAppVersion(path: string | null): AppVersionOutput {
  if (path === null) return { available: false };
  try {
    const text = readFileSync(path, "utf8");
    if (text.length > MAX_BYTES) return { available: false };
    return parseAppVersion(text);
  } catch {
    return { available: false };
  }
}
