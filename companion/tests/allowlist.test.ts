import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_ALLOWLIST_BYTES,
  MAX_ALLOWLIST_ENTRIES,
  parseAllowlist,
  readAllowlist,
  resolveAllowlistPath,
} from "../src/allowlist";

const A = "a".repeat(64);
const B = "b".repeat(64);
const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function temporaryFile(name = "companion-allowlist.txt"): { root: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), "companion-allowlist-"));
  temporaryRoots.push(root);
  return { root, path: join(root, name) };
}

describe("parseAllowlist", () => {
  test("accepts comments, blank lines, CRLF and duplicate identical pairs", () => {
    const result = parseAllowlist(
      ["# owner allowlist", "", "alpha:" + A, "beta:" + B, "alpha:" + A, ""].join("\r\n"),
    );
    expect(result).toEqual({
      present: true,
      valid: true,
      entries: new Map([
        ["alpha", A],
        ["beta", B],
      ]),
    });
  });

  test("accepts a UTF-8 BOM before the first entry", () => {
    const result = parseAllowlist("\ufeff" + "alpha:" + A + "\n");
    expect(result.valid).toBe(true);
    expect(result.entries.get("alpha")).toBe(A);
  });

  test("rejects every malformed line instead of skipping it", () => {
    for (const text of [
      "alpha",
      "alpha:",
      ":" + A,
      "alpha:" + A + " trailing",
      "alpha:" + A + ":extra",
      "Alpha:" + A,
      "-alpha:" + A,
      "alpha:" + A.toUpperCase(),
      "alpha:" + "a".repeat(63),
      "alpha:" + "a".repeat(65),
      "alpha: " + A + "\0",
    ]) {
      const result = parseAllowlist(text);
      expect(result.valid).toBe(false);
      expect(result.present).toBe(true);
    }
  });

  test("a conflicting duplicate invalidates the whole allowlist", () => {
    const result = parseAllowlist("alpha:" + A + "\n" + "alpha:" + B + "\n");
    expect(result.valid).toBe(false);
    expect(result.problem).toBe("duplicate_conflict");
    expect(result.entries.size).toBe(0);
  });

  test("caps the number of entries", () => {
    const lines = Array.from(
      { length: MAX_ALLOWLIST_ENTRIES + 1 },
      (_, index) => "plugin-" + index + ":" + A,
    );
    const result = parseAllowlist(lines.join("\n"));
    expect(result.valid).toBe(false);
    expect(result.problem).toBe("too_many");
  });

  test("an empty allowlist is valid and exports nothing", () => {
    expect(parseAllowlist("")).toEqual({ present: true, valid: true, entries: new Map() });
  });
});

describe("readAllowlist", () => {
  test("a missing file is absent, not an empty valid allowlist", () => {
    const { path } = temporaryFile("missing.txt");
    const result = readAllowlist(path);
    expect(result).toEqual({
      present: false,
      valid: false,
      entries: new Map(),
      problem: "missing",
    });
  });

  test("a regular owner file is read from one descriptor", () => {
    const { path } = temporaryFile();
    writeFileSync(path, "alpha:" + A + "\n", {mode:0o600});
    const result = readAllowlist(path);
    expect(result.present).toBe(true);
    expect(result.valid).toBe(true);
    expect(result.entries.get("alpha")).toBe(A);
  });

  test("a directory is not an allowlist", () => {
    const { root } = temporaryFile();
    const result = readAllowlist(root);
    expect(result.present).toBe(true);
    expect(result.valid).toBe(false);
    expect(result.problem).toBe("not_a_file");
  });

  test("a world-writable allowlist is rejected", () => {
    const { path } = temporaryFile();
    writeFileSync(path, "alpha:" + A + "\n", {mode:0o600});
    chmodSync(path, 0o666);
    const result = readAllowlist(path);
    expect(result.valid).toBe(false);
    expect(result.problem).toBe("world_writable");
  });

  test("an oversized allowlist is rejected before parsing", () => {
    const { path } = temporaryFile();
    writeFileSync(path, "#".repeat(MAX_ALLOWLIST_BYTES + 1), {mode:0o600});
    const result = readAllowlist(path);
    expect(result.valid).toBe(false);
    expect(result.problem).toBe("too_large");
  });

  test("invalid UTF-8 is rejected", () => {
    const { path } = temporaryFile();
    writeFileSync(path, Buffer.from([0xff, 0xfe, 0x0a]), {mode:0o600});
    const result = readAllowlist(path);
    expect(result.valid).toBe(false);
    expect(result.problem).toBe("invalid_utf8");
  });

  test("a null path is absent", () => {
    expect(readAllowlist(null)).toMatchObject({ present: false, valid: false, problem: "missing" });
  });

  test("a subdirectory named like a file is not followed as a file", () => {
    const { root } = temporaryFile();
    mkdirSync(join(root, "nested"));
    expect(readAllowlist(join(root, "nested")).problem).toBe("not_a_file");
  });

  test("a FIFO at the allowlist path is rejected without blocking", () => {
    if (process.platform === "win32") return;
    const { root } = temporaryFile();
    const fifo = join(root, "allowlist.fifo");
    const created = Bun.spawnSync(["mkfifo", fifo]);
    if (created.exitCode !== 0) return; // mkfifo unavailable in this environment
    expect(readAllowlist(fifo)).toMatchObject({
      present: true,
      valid: false,
      problem: "not_a_file",
    });
  });
});

describe("resolveAllowlistPath", () => {
  test("an explicit absolute path wins and a relative or null one fails closed", () => {
    expect(resolveAllowlistPath({ allowlistPath: "/etc/companion.txt" })).toBe("/etc/companion.txt");
    expect(resolveAllowlistPath({ allowlistPath: "relative.txt" })).toBeNull();
    expect(resolveAllowlistPath({ allowlistPath: null })).toBeNull();
  });

  test("the environment variable must be absolute", () => {
    expect(
      resolveAllowlistPath({
        env: { OPENCODE_REMOTE_COMPANION_ALLOWLIST: "/run/user/1000/allowlist.txt" },
      }),
    ).toBe("/run/user/1000/allowlist.txt");
    expect(
      resolveAllowlistPath({
        env: { OPENCODE_REMOTE_COMPANION_ALLOWLIST: "./allowlist.txt" },
      }),
    ).toBeNull();
    expect(
      resolveAllowlistPath({
        env: {
          OPENCODE_REMOTE_COMPANION_ALLOWLIST: "",
          HOME: "/home/tester",
        },
      }),
    ).toBeNull();
  });

  test("defaults to XDG_CONFIG_HOME then HOME/.config", () => {
    expect(
      resolveAllowlistPath({
        env: { XDG_CONFIG_HOME: "/xdg", HOME: "/home/tester" },
      }),
    ).toBe("/xdg/opencode-remote/companion-allowlist.txt");
    expect(resolveAllowlistPath({ env: { HOME: "/home/tester" } })).toBe(
      "/home/tester/.config/opencode-remote/companion-allowlist.txt",
    );
    expect(resolveAllowlistPath({ env: {} })).toBeNull();
  });

  test("a relative XDG_CONFIG_HOME falls back to HOME", () => {
    expect(
      resolveAllowlistPath({
        env: { XDG_CONFIG_HOME: "relative", HOME: "/home/tester" },
      }),
    ).toBe("/home/tester/.config/opencode-remote/companion-allowlist.txt");
  });
});
