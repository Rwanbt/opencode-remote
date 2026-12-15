import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { APP_VERSION_ENV, parseAppVersion, readAppVersion, resolveAppVersionPath } from "../src/app-version";
import { createHandlers, resolveDeps } from "../src/companion";
import { CompanionRpc } from "../src/rpc";

const H = "b".repeat(64);
const good = { versionCode: 3, versionName: "0.3.0", url: "https://example.test/rune-remote.apk", sha256: H };

describe("appVersion", () => {
  test("resolves default, env and explicit paths; rejects relative", () => {
    expect(resolveAppVersionPath({ env: {}, homeDir: "/home/u" })).toBe("/home/u/.config/opencode-remote/app-version.json");
    expect(resolveAppVersionPath({ env: { XDG_CONFIG_HOME: "/x" } })).toBe("/x/opencode-remote/app-version.json");
    expect(resolveAppVersionPath({ env: { [APP_VERSION_ENV]: "/v.json" } })).toBe("/v.json");
    expect(resolveAppVersionPath({ env: { [APP_VERSION_ENV]: "v.json" } })).toBeNull();
    expect(resolveAppVersionPath({ appVersionPath: "rel.json", env: {} })).toBeNull();
    expect(resolveAppVersionPath({ env: {} })).toBeNull();
  });

  test("parses a valid manifest, sha256 optional", () => {
    expect(parseAppVersion(JSON.stringify(good))).toEqual({ available: true, ...good });
    const { sha256: _, ...noHash } = good;
    expect(parseAppVersion(JSON.stringify(noHash))).toEqual({ available: true, ...noHash, sha256: null });
  });

  test("fails closed on invalid manifests", () => {
    for (const bad of [
      "not json",
      "[]",
      JSON.stringify({ ...good, versionCode: 0 }),
      JSON.stringify({ ...good, versionCode: 1.5 }),
      JSON.stringify({ ...good, versionName: "" }),
      JSON.stringify({ ...good, url: "http://example.test/a.apk" }),
      JSON.stringify({ ...good, url: "file:///etc/passwd" }),
      JSON.stringify({ ...good, url: "https://u:p@example.test/a.apk" }),
      JSON.stringify({ ...good, sha256: "XYZ" }),
      JSON.stringify({ ...good, extra: 1 }),
    ]) {
      expect(parseAppVersion(bad)).toEqual({ available: false });
    }
  });

  test("missing file and oversized file -> unavailable", () => {
    const dir = mkdtempSync(join(tmpdir(), "appv-"));
    expect(readAppVersion(join(dir, "none.json"))).toEqual({ available: false });
    const big = join(dir, "big.json");
    writeFileSync(big, " ".repeat(5000) + JSON.stringify(good));
    expect(readAppVersion(big)).toEqual({ available: false });
    expect(readAppVersion(null)).toEqual({ available: false });
  });

  test("handler reads the owner file and output passes the RPC schema", async () => {
    const dir = mkdtempSync(join(tmpdir(), "appv-"));
    const path = join(dir, "app-version.json");
    writeFileSync(path, JSON.stringify(good));
    const handlers = createHandlers(resolveDeps({ appVersionPath: path, discover: () => { throw new Error("unused"); }, packageScripts: () => null }));
    const out = await handlers.appVersion({}, undefined);
    expect(out).toEqual({ available: true, ...good });
    const m = CompanionRpc.methods.appVersion;
    expect(m.output["~standard"].validate(out)).toEqual({ value: out });
    expect(m.output["~standard"].validate({ available: false })).toEqual({ value: { available: false } });
    expect(m.input["~standard"].validate({ path: "/x" })).toHaveProperty("issues");
  });
});
