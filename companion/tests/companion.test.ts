import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ExternalRuneUiPlugin,
  ExternalUiPluginsDiscovery,
} from "../../bridge/rune-ui-plugins";
import {
  buildBundle,
  buildList,
  COMPANION_PLUGIN_ID,
  createCompanionPlugin,
  createHandlers,
  REFUSAL_MESSAGES,
  type CompanionDeps,
} from "../src/companion";
import {
  CompanionRpc,
  type PackageScriptsResult,
  type PortableDefinition,
} from "../src/rpc";

const A = "a".repeat(64);
const B = "b".repeat(64);
const BYTECODE = Buffer.from("PSBC-test-bytecode").toString("base64");
const SENSITIVE = "/sensitive/owner";

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function temporaryAllowlist(text: string): { root: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), "companion-test-"));
  temporaryRoots.push(root);
  const path = join(root, "allowlist.txt");
  writeFileSync(path, text, {mode:0o600});
  return { root, path };
}

function fakePlugin(overrides: Partial<ExternalRuneUiPlugin> = {}): ExternalRuneUiPlugin {
  return {
    id: "alpha",
    name: "alpha plugin",
    version: "1.0.0",
    contract: "1.19",
    entry: "init.js",
    os: ["web"],
    channels: ["local"],
    dir: SENSITIVE + "/.local/share/rune-opencode/plugins/alpha",
    folder: "alpha",
    manifestPath: SENSITIVE + "/.local/share/rune-opencode/plugins/alpha/plugin.toml",
    tier: "user",
    hash: A,
    files: ["init.js", "plugin.toml"],
    ...overrides,
  };
}

function fakeDiscovery(
  plugins: ExternalRuneUiPlugin[],
  readable = true,
): ExternalUiPluginsDiscovery {
  return {
    plugins,
    skipped: [
      {
        id: "hidden",
        folder: "hidden",
        dir: SENSITIVE + "/.local/share/rune-opencode/plugins/hidden",
        tier: "user",
        reason: "untrusted",
        detail: SENSITIVE + "/detail",
      },
    ],
    warnings: ["Rune's database was not found: " + SENSITIVE + "/opencode.sqlite"],
    paths: {
      appId: "rune-opencode",
      rooted: false,
      configDir: SENSITIVE + "/.config/rune-opencode",
      dataDir: SENSITIVE + "/.local/share/rune-opencode",
      overridePluginsDir: SENSITIVE + "/.config/rune-opencode/plugins-override",
      userPluginsDir: SENSITIVE + "/.local/share/rune-opencode/plugins",
      databasePath: SENSITIVE + "/.local/share/rune-opencode/opencode.sqlite",
    },
    channel: "local",
    database: { path: SENSITIVE + "/opencode.sqlite", readable },
  };
}

function sampleBundle(overrides: Partial<PackageScriptsResult> = {}): PackageScriptsResult {
  return {
    version: 1,
    id: "alpha",
    contract: "1.19",
    entry: "init.js",
    sourceHash: A,
    manifest: {
      id: "alpha",
      name: "alpha plugin",
      version: "1.0.0",
      contract: "1.19",
      entry: "init.js",
    },
    scripts: [{ path: "init.js", sha256: A, bytecode: BYTECODE }],
    assets: [{ path: "data.json", text: '{"ok":true}' }],
    ...overrides,
  };
}

interface DepsOptions {
  plugins?: ExternalRuneUiPlugin[];
  readable?: boolean;
  allowlistPath?: string | null;
  packageScripts?: (id: string) => unknown;
  discover?: () => ExternalUiPluginsDiscovery;
}

function depsFor(options: DepsOptions = {}): CompanionDeps {
  return {
    discover:
      options.discover ?? (() => fakeDiscovery(options.plugins ?? [], options.readable ?? true)),
    packageScripts: options.packageScripts ?? (() => sampleBundle()),
    ...(options.allowlistPath !== undefined ? { allowlistPath: options.allowlistPath } : {}),
  };
}

describe("list RPC", () => {
  test("projects active plugins without any host path, warning or skip detail", async () => {
    const { path } = temporaryAllowlist("alpha:" + A + "\nbeta:" + B + "\n");
    const result = buildList(
      depsFor({
        allowlistPath: path,
        plugins: [
          fakePlugin({ id: "alpha", hash: A }),
          fakePlugin({ id: "beta", hash: B, tier: "override", name: "beta plugin" }),
          fakePlugin({ id: "gamma", hash: B }),
        ],
      }),
    );

    expect(result.plugins.map((plugin) => plugin.id)).toEqual(["alpha", "beta", "gamma"]);
    expect(result.plugins[0]).toEqual({
      id: "alpha",
      sourceHash: A,
      name: "alpha plugin",
      version: "1.0.0",
      contract: "1.19",
      entry: "init.js",
      tier: "user",
      allowlisted: true,
      fileCount: 2,
    });
    expect(result.plugins[1].allowlisted).toBe(true);
    expect(result.plugins[2].allowlisted).toBe(false);
    expect(result.trustPolicy).toBeUndefined();

    const json = JSON.stringify(result);
    expect(json).not.toContain(SENSITIVE);
    expect(json).not.toContain('"dir"');
    expect(json).not.toContain("manifestPath");
    expect(json).not.toContain("warnings");
    expect(json).not.toContain("hidden");

    const validation = await CompanionRpc.methods.list.output["~standard"].validate(result);
    expect(validation).not.toHaveProperty("issues");
  });

  test("a missing, invalid or mismatched allowlist marks every plugin unexportable", () => {
    const missing = buildList(depsFor({ allowlistPath: null, plugins: [fakePlugin()] }));
    expect(missing.plugins[0].allowlisted).toBe(false);

    const invalid = temporaryAllowlist("not-a-pair\n");
    const invalidList = buildList(
      depsFor({ allowlistPath: invalid.path, plugins: [fakePlugin()] }),
    );
    expect(invalidList.plugins[0].allowlisted).toBe(false);

    const otherHash = temporaryAllowlist("alpha:" + B + "\n");
    const mismatched = buildList(
      depsFor({ allowlistPath: otherHash.path, plugins: [fakePlugin({ hash: A })] }),
    );
    expect(mismatched.plugins[0].allowlisted).toBe(false);
  });

  test("an unavailable profile or a discovery failure yields an empty list", () => {
    expect(buildList(depsFor({ readable: false, plugins: [fakePlugin()] }))).toEqual({ plugins: [] });
    expect(
      buildList(
        depsFor({
          discover: () => {
            throw new Error("profile exploded at " + SENSITIVE);
          },
        }),
      ),
    ).toEqual({ plugins: [] });
  });
});

describe("bundle RPC", () => {
  test("returns the exact packageScripts result for an allowlisted current hash", async () => {
    const { path } = temporaryAllowlist("alpha:" + A + "\n");
    const bundle = sampleBundle();
    let calledWith = "";
    const decision = buildBundle(
      { id: "alpha", sourceHash: A },
      depsFor({
        allowlistPath: path,
        plugins: [fakePlugin({ hash: A })],
        packageScripts: (id) => {
          calledWith = id;
          return bundle;
        },
      }),
    );

    expect(calledWith).toBe("alpha");
    expect(decision).toEqual({ ok: true, bundle });
    if (decision.ok) {
      expect(decision.bundle).toBe(bundle);
      const validation = await CompanionRpc.methods.bundle.output["~standard"].validate(
        decision.bundle,
      );
      expect(validation).not.toHaveProperty("issues");
    }
  });

  test("refuses before packageScripts when the allowlist is absent or invalid", () => {
    const calls: string[] = [];
    const packageScripts = (id: string) => {
      calls.push(id);
      return sampleBundle();
    };

    expect(
      buildBundle({ id: "alpha", sourceHash: A }, depsFor({ allowlistPath: null, packageScripts })),
    ).toEqual({ ok: false, code: "allowlist_unavailable" });

    const invalid = temporaryAllowlist("alpha\n");
    expect(
      buildBundle(
        { id: "alpha", sourceHash: A },
        depsFor({ allowlistPath: invalid.path, packageScripts }),
      ),
    ).toEqual({ ok: false, code: "allowlist_invalid" });
    expect(calls).toEqual([]);
  });

  test("refuses ids that are not allowlisted and hashes that do not match", () => {
    const { path } = temporaryAllowlist("beta:" + B + "\n");
    const packageScripts = () => {
      throw new Error("must not package");
    };

    expect(
      buildBundle(
        { id: "alpha", sourceHash: A },
        depsFor({ allowlistPath: path, plugins: [fakePlugin()], packageScripts }),
      ),
    ).toEqual({ ok: false, code: "not_allowlisted" });

    const alpha = temporaryAllowlist("alpha:" + A + "\n");
    expect(
      buildBundle(
        { id: "alpha", sourceHash: B },
        depsFor({ allowlistPath: alpha.path, plugins: [fakePlugin()], packageScripts }),
      ),
    ).toEqual({ ok: false, code: "hash_mismatch" });
    expect(
      buildBundle(
        { id: "alpha", sourceHash: A },
        depsFor({ allowlistPath: alpha.path, plugins: [fakePlugin({ hash: B })], packageScripts }),
      ),
    ).toEqual({ ok: false, code: "hash_mismatch" });
  });

  test("refuses an inactive plugin, an unavailable profile or a failed compiler", () => {
    const { path } = temporaryAllowlist("alpha:" + A + "\n");
    const input = { id: "alpha", sourceHash: A };

    expect(
      buildBundle(input, depsFor({ allowlistPath: path, plugins: [], packageScripts: () => sampleBundle() })),
    ).toEqual({ ok: false, code: "not_active" });
    expect(
      buildBundle(
        input,
        depsFor({ allowlistPath: path, readable: false, plugins: [fakePlugin()], packageScripts: () => sampleBundle() }),
      ),
    ).toEqual({ ok: false, code: "profile_unavailable" });
    expect(
      buildBundle(input, depsFor({ allowlistPath: path, plugins: [fakePlugin()], packageScripts: () => {
        throw new Error("compiler failed at " + SENSITIVE);
      } })),
    ).toEqual({ ok: false, code: "bundle_failed" });
  });

  test("refuses a package whose shape or expected identity is wrong", () => {
    const { path } = temporaryAllowlist("alpha:" + A + "\n");
    const input = { id: "alpha", sourceHash: A };
    const cases: Array<[unknown, string]> = [
      [null, "bundle_invalid"],
      [{ ...sampleBundle(), version: 2 }, "bundle_invalid"],
      [{ ...sampleBundle(), entry: "/etc/passwd" }, "bundle_invalid"],
      [{ ...sampleBundle(), sourceHash: B }, "bundle_invalid"],
      [{ ...sampleBundle(), id: "beta" }, "bundle_invalid"],
      [{ ...sampleBundle(), contract: "1.20" }, "bundle_invalid"],
      [
        {
          ...sampleBundle(),
          entry: "other.js",
          manifest: { id: "alpha", entry: "other.js" },
          scripts: [{ path: "other.js", sha256: A, bytecode: BYTECODE }],
        },
        "bundle_invalid",
      ],
      [
        {
          ...sampleBundle(),
          scripts: [{ path: "other.js", sha256: A, bytecode: BYTECODE }],
          assets: [{ path: "../secret", text: "x" }],
        },
        "bundle_invalid",
      ],
    ];
    for (const [bundle, code] of cases) {
      expect(
        buildBundle(
          input,
          depsFor({ allowlistPath: path, plugins: [fakePlugin()], packageScripts: () => bundle }),
        ),
      ).toEqual({ ok: false, code });
    }
  });

  test("re-discovers after packaging and refuses a hash changed mid-flight", () => {
    const { path } = temporaryAllowlist("alpha:" + A + "\n");
    let discoveries = 0;
    const deps = depsFor({
      allowlistPath: path,
      discover: () => {
        discoveries += 1;
        return fakeDiscovery([fakePlugin({ hash: discoveries === 1 ? A : B })]);
      },
      packageScripts: () => sampleBundle(),
    });

    expect(buildBundle({ id: "alpha", sourceHash: A }, deps)).toEqual({
      ok: false,
      code: "hash_changed",
    });
    expect(discoveries).toBe(2);
  });

  test("a successful bundle discovers twice and leaves no path in the output", () => {
    const { path, root } = temporaryAllowlist("alpha:" + A + "\n");
    let discoveries = 0;
    const deps = depsFor({
      allowlistPath: path,
      discover: () => {
        discoveries += 1;
        return fakeDiscovery([fakePlugin()]);
      },
      packageScripts: () => sampleBundle(),
    });

    const decision = buildBundle({ id: "alpha", sourceHash: A }, deps);
    expect(decision.ok).toBe(true);
    expect(discoveries).toBe(2);
    expect(JSON.stringify(decision)).not.toContain(root);
    expect(JSON.stringify(decision)).not.toContain(SENSITIVE);
  });
});

describe("RPC handlers and plugin setup", () => {
  test("maps a refusal to the refused RPC error with a fixed path-free message", async () => {
    const { root } = temporaryAllowlist("");
    const handlers = createHandlers(
      depsFor({
        allowlistPath: null,
        packageScripts: () => {
          throw new Error("must not package");
        },
      }),
    );
    const context = {
      error: (type: string, message: string, data: unknown) => ({ type, message, data }),
    };

    const result = (await handlers.bundle({ id: "alpha", sourceHash: A }, context)) as {
      type: string;
      message: string;
      data: { code: string };
    };
    expect(result).toEqual({
      type: "refused",
      message: REFUSAL_MESSAGES.allowlist_unavailable,
      data: { code: "allowlist_unavailable" },
    });
    expect(JSON.stringify(result)).not.toContain(root);
    expect(JSON.stringify(result)).not.toContain("hash");
  });

  test("returns the package directly on success and serves list", async () => {
    const { path } = temporaryAllowlist("alpha:" + A + "\n");
    const bundle = sampleBundle();
    const handlers = createHandlers(
      depsFor({
        allowlistPath: path,
        plugins: [fakePlugin()],
        packageScripts: () => bundle,
      }),
    );
    const context = { error: () => ({ type: "refused", message: "unexpected", data: {} }) };

    await expect(handlers.bundle({ id: "alpha", sourceHash: A }, context)).resolves.toBe(bundle);
    await expect(handlers.list({}, context)).resolves.toEqual({
      plugins: [
        expect.objectContaining({ id: "alpha", sourceHash: A, allowlisted: true }),
      ],
    });
  });

  test("setup registers exactly the companion RPC and disposes it", async () => {
    const plugin = createCompanionPlugin({
      allowlistPath: null,
      discover: () => fakeDiscovery([]),
      packageScripts: () => sampleBundle(),
    });
    expect(plugin.id).toBe(COMPANION_PLUGIN_ID);

    let registered: [PortableDefinition, Record<string, unknown>] | undefined;
    let disposed = false;
    const cleanup = await plugin.setup({
      rpc: {
        register: async (definition, handlers) => {
          registered = [definition, handlers];
          return {
            dispose: async () => {
              disposed = true;
            },
          };
        },
      },
    });

    expect(registered?.[0]).toBe(CompanionRpc);
    expect(Object.keys(registered?.[1] ?? {})).toEqual(["list", "bundle", "appVersion"]);
    await cleanup();
    expect(disposed).toBe(true);
  });

  test("the source starts no listener and reads no arbitrary file", () => {
    for (const file of ["rpc.ts", "allowlist.ts", "companion.ts", "index.ts"]) {
      const source = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
      expect(source).not.toMatch(
        /Bun\.serve|createServer|\.listen\(|node:http|node:net|node:https|WebSocket|fetch\(/,
      );
    }
    const companionSource = readFileSync(new URL("../src/companion.ts", import.meta.url), "utf8");
    expect(companionSource).not.toMatch(/readFile|readdir|createReadStream|openSync|readSync/);
  });
});

test("owner mirror policy follows trusted additions and rejects stale client hashes", () => {
  const {path} = temporaryAllowlist("mirror-trusted-desktop\n");
  const plugins: ExternalRuneUiPlugin[] = [];
  const deps = depsFor({plugins, allowlistPath:path});
  expect(buildList(deps).plugins).toHaveLength(0);
  expect(buildList(deps).trustPolicy).toBe("owner-mirror");
  plugins.push(fakePlugin());
  expect(buildList(deps).plugins[0].allowlisted).toBe(true);
  expect(buildList(deps).trustPolicy).toBe("owner-mirror");
  expect(buildBundle({id:"alpha",sourceHash:A},deps).ok).toBe(true);
  plugins[0] = fakePlugin({hash:B});
  expect(buildBundle({id:"alpha",sourceHash:A},deps).ok).toBe(false);
  plugins.pop();
  expect(buildBundle({id:"alpha",sourceHash:A},deps).ok).toBe(false);
});
