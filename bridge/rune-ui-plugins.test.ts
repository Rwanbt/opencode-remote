import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  discoverExternalUiPlugins,
  verifiedPayload,
  resolveRuneLinuxPaths,
  type PluginTier,
} from "./rune-ui-plugins";

interface Fixture {
  root: string;
  configDir: string;
  dataDir: string;
  databasePath: string;
  options: { configDir: string; dataDir: string };
}

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "rune-bridge-"));
  temporaryRoots.push(root);
  const configDir = join(root, "config", "rune-opencode");
  const dataDir = join(root, "data", "rune-opencode");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const databasePath = join(dataDir, "opencode.sqlite");

  withDatabase(databasePath, (db) => {
    db.exec(
      "CREATE TABLE plugin (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, manifest TEXT, revision TEXT) WITHOUT ROWID;" +
        "CREATE TABLE plugin_trust (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, trusted_at INTEGER NOT NULL) WITHOUT ROWID;",
    );
  });

  return {
    root,
    configDir,
    dataDir,
    databasePath,
    options: { configDir, dataDir },
  };
}

function withDatabase<T>(path: string, run: (db: Database) => T): T {
  const db = new Database(path, { create: true });
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function pluginManifest(id: string, extra = ""): string {
  return [
    "#:schema ../plugin.schema.json",
    `id = ${JSON.stringify(id)}`,
    `name = ${JSON.stringify(`${id} plugin`)}`,
    'version = "1.0.0"',
    'contract = "1.19"',
    'entry = "init.js"',
    extra,
    "",
  ].join("\n");
}

function writePlugin(
  fixture: Fixture,
  tier: PluginTier,
  id: string,
  files: Record<string, string>,
): string {
  const base =
    tier === "override"
      ? join(fixture.configDir, "plugins-override")
      : join(fixture.dataDir, "plugins");
  const dir = join(base, id);
  for (const [relative, content] of Object.entries(files)) {
    const path = join(dir, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return dir;
}

function hashFiles(files: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const [path, content] of Object.entries(files).sort(([a], [b]) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  )) {
    hash.update(Buffer.from(path, "utf8"));
    hash.update(Buffer.from([0]));
    hash.update(Buffer.from(content, "utf8"));
    hash.update(Buffer.from([0]));
  }
  return hash.digest("hex");
}

function trust(fixture: Fixture, id: string, sha256: string): void {
  withDatabase(fixture.databasePath, (db) => {
    db.query(
      "INSERT INTO plugin_trust (id, sha256, trusted_at) VALUES (?, ?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET sha256 = excluded.sha256, trusted_at = excluded.trusted_at",
    ).run(id, sha256, Date.now());
  });
}

function setEnabled(fixture: Fixture, id: string, enabled: boolean): void {
  withDatabase(fixture.databasePath, (db) => {
    db.query(
      "INSERT INTO plugin (id, enabled) VALUES (?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled",
    ).run(id, enabled ? 1 : 0);
  });
}

const ALPHA_FILES = {
  "plugin.toml": pluginManifest("alpha"),
  "init.js": "module.exports = { setup() {} };\n",
};

describe("discoverExternalUiPlugins", () => {
  test("discovers a trusted, enabled installed plugin", () => {
    const fixture = makeFixture();
    const dir = writePlugin(fixture, "user", "alpha", ALPHA_FILES);
    const sha256 = hashFiles(ALPHA_FILES);
    trust(fixture, "alpha", sha256);

    const result = discoverExternalUiPlugins(fixture.options);

    expect(result.plugins).toHaveLength(1);
    expect(result.plugins[0]).toMatchObject({
      id: "alpha",
      name: "alpha plugin",
      version: "1.0.0",
      contract: "1.19",
      entry: "init.js",
      dir,
      folder: "alpha",
      tier: "user",
      hash: sha256,
      manifestPath: join(dir, "plugin.toml"),
    });
    expect(result.plugins[0]?.files).toEqual(["init.js", "plugin.toml"]);
    expect(result.skipped).toEqual([]);
    expect(result.database.readable).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  test("a newly added second plugin appears on the next discovery", () => {
    const fixture = makeFixture();
    writePlugin(fixture, "user", "alpha", ALPHA_FILES);
    trust(fixture, "alpha", hashFiles(ALPHA_FILES));

    expect(discoverExternalUiPlugins(fixture.options).plugins.map((p) => p.id)).toEqual(["alpha"]);

    const betaFiles = {
      "plugin.toml": pluginManifest("beta"),
      "init.js": "module.exports = { setup() {} };\n",
    };
    writePlugin(fixture, "user", "beta", betaFiles);
    trust(fixture, "beta", hashFiles(betaFiles));

    expect(discoverExternalUiPlugins(fixture.options).plugins.map((p) => p.id)).toEqual([
      "alpha",
      "beta",
    ]);
  });

  test("changed files are not trusted even when the old SHA-256 is recorded", () => {
    const fixture = makeFixture();
    const dir = writePlugin(fixture, "user", "alpha", ALPHA_FILES);
    trust(fixture, "alpha", hashFiles(ALPHA_FILES));
    writeFileSync(join(dir, "init.js"), "module.exports = { setup() { /* changed */ } };\n");

    const result = discoverExternalUiPlugins(fixture.options);

    expect(result.plugins).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({ id: "alpha", tier: "user", reason: "files_changed" });
  });

  test("a plugin with no trust record is skipped as untrusted", () => {
    const fixture = makeFixture();
    writePlugin(fixture, "user", "alpha", ALPHA_FILES);

    const result = discoverExternalUiPlugins(fixture.options);

    expect(result.plugins).toEqual([]);
    expect(result.skipped[0]).toMatchObject({ id: "alpha", reason: "untrusted" });
  });

  test("an explicitly disabled plugin is skipped even when trusted", () => {
    const fixture = makeFixture();
    writePlugin(fixture, "user", "alpha", ALPHA_FILES);
    trust(fixture, "alpha", hashFiles(ALPHA_FILES));
    setEnabled(fixture, "alpha", false);

    const result = discoverExternalUiPlugins(fixture.options);

    expect(result.plugins).toEqual([]);
    expect(result.skipped[0]).toMatchObject({ id: "alpha", reason: "disabled" });
  });

  test("an override owns its id before an installed plugin with the same id", () => {
    const fixture = makeFixture();
    writePlugin(fixture, "override", "alpha", ALPHA_FILES);
    writePlugin(fixture, "user", "alpha", ALPHA_FILES);
    trust(fixture, "alpha", hashFiles(ALPHA_FILES));

    const result = discoverExternalUiPlugins(fixture.options);

    expect(result.plugins).toHaveLength(1);
    expect(result.plugins[0]?.tier).toBe("override");
    expect(result.skipped).toContainEqual(
      expect.objectContaining({ id: "alpha", tier: "user", reason: "duplicate_id" }),
    );
  });

  test("an installed plugin may not shadow a built-in id, but an override may replace one", () => {
    const fixture = makeFixture();
    const files = {
      "plugin.toml": pluginManifest("usage"),
      "init.js": "module.exports = { setup() {} };\n",
    };
    writePlugin(fixture, "user", "usage", files);
    trust(fixture, "usage", hashFiles(files));

    const shadowed = discoverExternalUiPlugins(fixture.options);
    expect(shadowed.plugins).toEqual([]);
    expect(shadowed.skipped[0]).toMatchObject({ id: "usage", reason: "shadows_builtin" });

    writePlugin(fixture, "override", "usage", files);
    const replaced = discoverExternalUiPlugins(fixture.options);
    expect(replaced.plugins).toHaveLength(1);
    expect(replaced.plugins[0]).toMatchObject({ id: "usage", tier: "override" });
  });

  test("only kept files participate in the trust hash", () => {
    const fixture = makeFixture();
    const files = {
      "plugin.toml": pluginManifest("alpha"),
      "init.js": "module.exports = { setup() {} };\n",
      "data.json": '{"ok":true}\n',
      "icons/pill.svg": "<svg></svg>",
      "notes.txt": "not read by the host",
      ".hidden/secret.js": "module.exports = 1;",
    };
    writePlugin(fixture, "user", "alpha", files);
    trust(
      fixture,
      "alpha",
      hashFiles({
        "plugin.toml": files["plugin.toml"],
        "init.js": files["init.js"],
        "data.json": files["data.json"],
        "icons/pill.svg": files["icons/pill.svg"],
      }),
    );

    const result = discoverExternalUiPlugins(fixture.options);

    expect(result.plugins).toHaveLength(1);
    expect(result.plugins[0]?.files).toEqual([
      "data.json",
      "icons/pill.svg",
      "init.js",
      "plugin.toml",
    ]);
  });

  test("discovery leaves the database and profile folders unchanged", () => {
    const fixture = makeFixture();
    writePlugin(fixture, "user", "alpha", ALPHA_FILES);
    trust(fixture, "alpha", hashFiles(ALPHA_FILES));

    const beforeDatabase = readFileSync(fixture.databasePath);
    const beforeData = readdirSync(fixture.dataDir).sort();
    const beforeConfig = readdirSync(fixture.configDir).sort();

    discoverExternalUiPlugins(fixture.options);
    discoverExternalUiPlugins(fixture.options);

    expect(readFileSync(fixture.databasePath).equals(beforeDatabase)).toBe(true);
    expect(readdirSync(fixture.dataDir).sort()).toEqual(beforeData);
    expect(readdirSync(fixture.configDir).sort()).toEqual(beforeConfig);
  });
});

describe("resolveRuneLinuxPaths", () => {
  test("uses the upstream XDG layout, and RUNE_DIRS_ROOT moves every folder", () => {
    const xdg = resolveRuneLinuxPaths({
      env: { HOME: "/home/tester" },
      homeDir: "/home/tester",
    });
    expect(xdg).toMatchObject({
      appId: "rune-opencode",
      rooted: false,
      configDir: "/home/tester/.config/rune-opencode",
      dataDir: "/home/tester/.local/share/rune-opencode",
      overridePluginsDir: "/home/tester/.config/rune-opencode/plugins-override",
      userPluginsDir: "/home/tester/.local/share/rune-opencode/plugins",
      databasePath: "/home/tester/.local/share/rune-opencode/opencode.sqlite",
    });

    const rooted = resolveRuneLinuxPaths({
      env: { HOME: "/home/tester", RUNE_DIRS_ROOT: "/scratch/rune" },
      appId: "rune-opencode.beta",
    });
    expect(rooted).toMatchObject({
      appId: "rune-opencode",
      rooted: true,
      configDir: "/scratch/rune/config/rune-opencode",
      dataDir: "/scratch/rune/data/rune-opencode",
      databasePath: "/scratch/rune/data/rune-opencode/opencode.sqlite",
    });
  });
});
test("an exclusive Rune WAL includes committed changes, not uncommitted enables", () => {
  const fixture = makeFixture();
  writePlugin(fixture, "user", "alpha", ALPHA_FILES);
  withDatabase(fixture.databasePath, db => {
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    db.query("INSERT INTO plugin_trust VALUES (?, ?, ?)").run("alpha", hashFiles(ALPHA_FILES), 1);
    expect(discoverExternalUiPlugins(fixture.options).plugins.map(p => p.id)).toEqual(["alpha"]);
    db.exec("INSERT INTO plugin(id, enabled) VALUES ('alpha', 0); BEGIN; UPDATE plugin SET enabled=1");
    expect(discoverExternalUiPlugins(fixture.options).skipped[0]?.reason).toBe("disabled");
    db.exec("COMMIT");
    expect(discoverExternalUiPlugins(fixture.options).plugins.map(p => p.id)).toEqual(["alpha"]);
  });
});

test("profile failure is distinct from an untrusted plugin", () => {
  const fixture = makeFixture();
  writePlugin(fixture, "user", "alpha", ALPHA_FILES);
  writeFileSync(fixture.databasePath, "broken");
  const result = discoverExternalUiPlugins(fixture.options);
  expect(result.database.readable).toBe(false);
  expect(result.skipped[0]?.reason).toBe("profile_unavailable");
  expect(result.plugins).toHaveLength(0);
});
test("script packaging refuses a modified plugin after discovery", () => {
  const fixture = makeFixture();
  const dir = writePlugin(fixture, "user", "alpha", ALPHA_FILES);
  trust(fixture, "alpha", hashFiles(ALPHA_FILES));
  const plugin = discoverExternalUiPlugins(fixture.options).plugins[0];
  expect(verifiedPayload(plugin).scripts.map(file => file.path)).toEqual(["init.js"]);
  writeFileSync(join(dir, "init.js"), "module.exports = {};");
  expect(() => verifiedPayload(plugin)).toThrow("changed after discovery");
});
