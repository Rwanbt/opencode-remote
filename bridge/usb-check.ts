import { createHash } from "node:crypto";
import { discoverExternalUiPlugins, verifiedPayload } from "./rune-ui-plugins";

const compiler = process.env.REMOTE_PSBC ?? `${import.meta.dir}/../../builds/rune-dev/target/debug/remote-psbc`;

function compile(path: string, bytes: Buffer) {
  const result = Bun.spawnSync([compiler, path], { stdin: bytes, stdout: "pipe", stderr: "pipe" });
  if (!result.success || result.stdout.toString("ascii", 0, 4) !== "PSBC") {
    throw new Error(`Compilation failed for ${path}: ${result.stderr.toString().slice(0, 160)}`);
  }
  return {
    path,
    sha256: createHash("sha256").update(result.stdout).digest("hex"),
    bytecode: result.stdout.toString("base64"),
  };
}

// A diagnostic payload only. No plugin code is executed or installed.
export function packageScripts(id: string) {
  const inventory = discoverExternalUiPlugins();
  if (!inventory.database.readable) throw new Error("Rune profile unavailable");
  const plugin = inventory.plugins.find(p => p.id === id);
  if (!plugin) throw new Error("Plugin absent, disabled, or not trusted");
  if (plugin.os.length && !plugin.os.includes("web")) throw new Error("Desktop only");
  const {manifest, scripts: modules, assets} = verifiedPayload(plugin);
  const scripts = modules.map(file => compile(file.path, file.bytes));
  const entries = plugin.entry === "init.js" ? ["init.js","init.ts","init.tsx","init.jsx"] : [plugin.entry];
  const entry = entries.find(name => scripts.some(script => script.path === name));
  if (!entry) throw new Error("Missing entry");
  manifest.entry = entry;
  return { version: 1, id, contract: plugin.contract, entry, sourceHash: plugin.hash, manifest, scripts, assets };
}

if (import.meta.main) {
  const payload = Buffer.from(JSON.stringify(packageScripts(Bun.argv[2])));
  const expected = createHash("sha256").update(payload).digest("hex");
  const result = Bun.spawnSync(["adb", "shell", "-T", "sha256sum"], {
    stdin: payload, stdout: "pipe", stderr: "pipe", timeout: 15000,
  });
  if (!result.success || result.stdout.toString().trim().split(/\s+/)[0] !== expected) {
    throw new Error(`USB digest verification failed: ${result.stderr.toString().slice(0, 120)}`);
  }
  console.log(JSON.stringify({ id: Bun.argv[2], bytes: payload.length, deviceSha256: expected }));
}