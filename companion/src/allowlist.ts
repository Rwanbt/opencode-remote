/**
 * Owner-configured local export allowlist for the companion plugin.
 *
 * Format: one `id:sha256` pair per line, `#` comments and blank lines allowed. The file is
 * read fresh on every list/bundle call, is never written by the plugin, and never travels over
 * RPC. Any malformed, unreadable, oversized, foreign-owned or world-writable file makes the
 * whole allowlist invalid (fail closed). Nothing here starts a listener or reads other files.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const ALLOWLIST_ENV = "OPENCODE_REMOTE_COMPANION_ALLOWLIST";
export const MAX_ALLOWLIST_BYTES = 64 * 1024;
export const MAX_ALLOWLIST_ENTRIES = 256;

const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export type AllowlistProblem =
  | "missing"
  | "not_a_file"
  | "too_large"
  | "unreadable"
  | "not_owned"
  | "world_writable"
  | "invalid_utf8"
  | "invalid_line"
  | "duplicate_conflict"
  | "too_many";

export interface Allowlist {
  readonly mirrorDesktop?: boolean;
  readonly present: boolean;
  readonly valid: boolean;
  readonly entries: ReadonlyMap<string, string>;
  readonly problem?: AllowlistProblem;
}

export interface ResolveAllowlistOptions {
  /** Explicit path (`null` disables the allowlist). Defaults to the env var, then XDG config. */
  readonly allowlistPath?: string | null;
  readonly env?: Record<string, string | undefined>;
  readonly homeDir?: string;
}

const MISSING: Allowlist = {
  present: false,
  valid: false,
  entries: new Map(),
  problem: "missing",
};

function invalid(problem: AllowlistProblem, present = true): Allowlist {
  return { present, valid: false, entries: new Map(), problem };
}

/** Resolve the allowlist path without reading it. A relative configured path fails closed. */
export function resolveAllowlistPath(options: ResolveAllowlistOptions = {}): string | null {
  const env = options.env ?? process.env;
  if (options.allowlistPath !== undefined) {
    return options.allowlistPath !== null && isAbsolute(options.allowlistPath)
      ? options.allowlistPath
      : null;
  }
  const fromEnv = env[ALLOWLIST_ENV];
  if (fromEnv !== undefined) {
    return fromEnv.length > 0 && isAbsolute(fromEnv) ? fromEnv : null;
  }
  const configHome =
    env.XDG_CONFIG_HOME !== undefined && isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : (() => {
          const home = options.homeDir ?? env.HOME;
          return home !== undefined && home.length > 0 ? join(home, ".config") : null;
        })();
  return configHome === null ? null : join(configHome, "opencode-remote", "companion-allowlist.txt");
}

/** Parse an allowlist body. Every non-comment line must be exactly `id:sha256`. */
export function parseAllowlist(text: string): Allowlist {
  const entries = new Map<string, string>();
  if (text.trim() === "mirror-trusted-desktop") {
    return {present: true, valid: true, mirrorDesktop: true, entries};
  }
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0 || line.indexOf(":", colon + 1) !== -1) return invalid("invalid_line");
    const id = line.slice(0, colon).trim();
    const hash = line.slice(colon + 1).trim();
    if (!PLUGIN_ID_PATTERN.test(id) || !SHA256_PATTERN.test(hash)) return invalid("invalid_line");
    const existing = entries.get(id);
    if (existing !== undefined) {
      if (existing !== hash) return invalid("duplicate_conflict");
      continue;
    }
    if (entries.size >= MAX_ALLOWLIST_ENTRIES) return invalid("too_many");
    entries.set(id, hash);
  }
  return { present: true, valid: true, entries };
}

/** Read the allowlist file from a single file descriptor, failing closed on any anomaly. */
export function readAllowlist(path: string | null): Allowlist {
  if (path === null) return MISSING;
  let fd: number;
  try {
    // O_NONBLOCK keeps a FIFO planted at the path from hanging setup; fstat then rejects it.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? MISSING : invalid("unreadable");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return invalid("not_a_file");
    if (stat.size > MAX_ALLOWLIST_BYTES) return invalid("too_large");
    const getuid = (process as { getuid?: () => number }).getuid;
    if (typeof getuid === "function" && stat.uid !== getuid()) return invalid("not_owned");
    if ((stat.mode & 0o022) !== 0) return invalid("world_writable");
    // Read at most one byte past the cap so a growing file can never force a huge allocation.
    const buffer = Buffer.allocUnsafe(MAX_ALLOWLIST_BYTES + 1);
    let read: number;
    try {
      read = readSync(fd, buffer, 0, buffer.length, 0);
    } catch {
      return invalid("unreadable");
    }
    if (read > MAX_ALLOWLIST_BYTES) return invalid("too_large");
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, read));
    } catch {
      return invalid("invalid_utf8");
    }
    return parseAllowlist(text);
  } catch {
    return invalid("unreadable");
  } finally {
    try {
      closeSync(fd);
    } catch {
      // A close failure must not turn a refusal into an exception.
    }
  }
}
