import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  BUNDLE_REFUSAL_CODES,
  CompanionRpc,
  COMPANION_RPC_ID,
  COMPANION_RPC_VENDOR,
  type PortableValueSchema,
} from "../src/rpc";

const A = "a".repeat(64);
const BYTECODE = Buffer.from("PSBC-test-bytecode").toString("base64");

type ValidateResult = { value?: unknown; issues?: ReadonlyArray<{ message: string }> };

async function validate(schema: PortableValueSchema, value: unknown): Promise<ValidateResult> {
  return (await schema["~standard"].validate(value)) as ValidateResult;
}

async function expectAccepted(schema: PortableValueSchema, value: unknown): Promise<void> {
  const result = await validate(schema, value);
  expect(result.issues).toBeUndefined();
  expect(result.value).toBe(value);
}

async function expectRejected(
  schema: PortableValueSchema,
  value: unknown,
  message: string,
): Promise<void> {
  const result = await validate(schema, value);
  expect(result.issues).toEqual([{ message }]);
  expect(result).not.toHaveProperty("value");
}

function sampleBundle(): Record<string, unknown> {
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
  };
}

function sampleList() {
  return {
    plugins: [
      {
        id: "alpha",
        sourceHash: A,
        name: "alpha plugin",
        version: "1.0.0",
        contract: "1.19",
        entry: "init.js",
        tier: "user",
        allowlisted: true,
        fileCount: 2,
      },
    ],
  };
}

const methods = CompanionRpc.methods;

describe("companion RPC definition", () => {
  test("uses the rune.remote-ui id, no events and exactly list and bundle", () => {
    expect(COMPANION_RPC_ID).toBe("rune.remote-ui");
    expect(CompanionRpc.id).toBe("rune.remote-ui");
    expect(CompanionRpc.events).toEqual({});
    expect(Object.keys(methods)).toEqual(["list", "bundle", "appVersion"]);
    expect(Object.keys(methods.bundle.errors ?? {})).toEqual(["refused"]);
  });

  test("uses Standard Schema v1 validators with no runtime type field", () => {
    for (const method of Object.values(methods)) {
      for (const schema of [method.input, method.output]) {
        expect(schema["~standard"]).toEqual(
          expect.objectContaining({ version: 1, vendor: COMPANION_RPC_VENDOR }),
        );
        expect(schema["~standard"]).not.toHaveProperty("types");
      }
    }
    expect(methods.bundle.errors?.refused["~standard"]).toEqual(
      expect.objectContaining({ version: 1, vendor: COMPANION_RPC_VENDOR }),
    );
  });

  test("defines only the two wire methods and no file or path input", () => {
    const source = readFileSync(new URL("../src/rpc.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/(?:from|import)\s*\(?\s*["']@opencode\//);
    expect(source).not.toMatch(/Bun\.serve|createServer|\.listen\(|node:http|node:net|node:https/);
  });

  test("list accepts only the empty object", async () => {
    await expectAccepted(methods.list.input, {});
    for (const value of [null, undefined, [], "list", 1, { path: "/etc/passwd" }]) {
      await expectRejected(methods.list.input, value, "input must be an empty object");
    }
  });

  test("bundle accepts exactly id and sourceHash", async () => {
    await expectAccepted(methods.bundle.input, { id: "alpha", sourceHash: A });
    for (const value of [null, undefined, [], "alpha", 1]) {
      await expectRejected(methods.bundle.input, value, "input must be an object");
    }
    await expectRejected(
      methods.bundle.input,
      { id: "alpha", sourceHash: A, path: "/etc/passwd" },
      "input must contain only id and sourceHash",
    );
    await expectRejected(
      methods.bundle.input,
      { id: "alpha", sourceHash: A, url: "https://example.test" },
      "input must contain only id and sourceHash",
    );
    await expectRejected(methods.bundle.input, {}, "id must be a plugin id");
    await expectRejected(methods.bundle.input, { id: "Alpha", sourceHash: A }, "id must be a plugin id");
    await expectRejected(methods.bundle.input, { id: "alpha" }, "sourceHash must be a lowercase SHA-256 hex digest");
    await expectRejected(
      methods.bundle.input,
      { id: "alpha", sourceHash: A.toUpperCase() },
      "sourceHash must be a lowercase SHA-256 hex digest",
    );
  });

  test("list output is exactly { plugins: [...] } with only relative paths", async () => {
    await expectAccepted(methods.list.output, sampleList());
    await expectAccepted(methods.list.output, { ...sampleList(), trustPolicy: "owner-mirror" });
    const cases: Array<[unknown, string]> = [
      [null, "output must be an object"],
      [[], "output must be an object"],
      [{ plugins: [], extra: true }, "output must contain only plugins and an optional trustPolicy"],
      [{ plugins: [], trustPolicy: "pinned" }, 'trustPolicy must be "owner-mirror"'],
      [{ plugins: "alpha" }, "plugins must be an array"],
      [{ plugins: [{ ...sampleList().plugins[0], dir: "/home/owner" }] }, "plugin must contain exactly the listed fields"],
      [{ plugins: [{ ...sampleList().plugins[0], entry: "/etc/passwd" }] }, "plugin entry must be a relative path"],
      [{ plugins: [{ ...sampleList().plugins[0], sourceHash: "A".repeat(64) }] }, "plugin sourceHash is not valid"],
      [{ plugins: [{ ...sampleList().plugins[0], tier: "dev" }] }, "plugin tier is not valid"],
      [{ plugins: [{ ...sampleList().plugins[0], allowlisted: "yes" }] }, "plugin allowlisted must be a boolean"],
      [{ plugins: [{ ...sampleList().plugins[0], fileCount: -1 }] }, "plugin fileCount must be a non-negative integer"],
      [{ plugins: [{ ...sampleList().plugins[0], fileCount: 1.5 }] }, "plugin fileCount must be a non-negative integer"],
    ];
    for (const [value, message] of cases) await expectRejected(methods.list.output, value, message);
  });

  test("bundle output accepts a full packageScripts result", async () => {
    await expectAccepted(methods.bundle.output, sampleBundle());
  });

  test("bundle output rejects a malformed or path-bearing package", async () => {
    const cases: Array<[unknown, string]> = [
      [null, "output must be an object"],
      [[], "output must be an object"],
      [{ ...sampleBundle(), version: 2 }, "version must be 1"],
      [{ ...sampleBundle(), id: "Alpha" }, "id must be a plugin id"],
      [{ ...sampleBundle(), contract: "" }, "contract must be a non-empty string"],
      [{ ...sampleBundle(), entry: "/etc/passwd" }, "entry must be a relative path"],
      [{ ...sampleBundle(), entry: "../init.js" }, "entry must be a relative path"],
      [{ ...sampleBundle(), sourceHash: A.toUpperCase() }, "sourceHash must be a lowercase SHA-256 hex digest"],
      [{ ...sampleBundle(), manifest: undefined }, "manifest must be an object"],
      [{ ...sampleBundle(), manifest: { id: "beta" } }, "manifest.id must equal id"],
      [{ ...sampleBundle(), manifest: { id: "alpha", entry: "other.js" } }, "manifest.entry must equal entry"],
      [{ ...sampleBundle(), manifest: { id: "alpha", contract: "1.20" } }, "manifest.contract must equal contract"],
      [{ ...sampleBundle(), manifest: { id: "alpha", app: "/usr/bin/app" } }, "manifest.app must be a relative path"],
      [{ ...sampleBundle(), scripts: [] }, "scripts must be a non-empty array"],
      [{ ...sampleBundle(), scripts: "init.js" }, "scripts must be a non-empty array"],
      [{ ...sampleBundle(), scripts: [{ path: "/etc/passwd", sha256: A, bytecode: BYTECODE }] }, "script path must be a relative path"],
      [{ ...sampleBundle(), scripts: [{ path: "init.js", sha256: "a", bytecode: BYTECODE }] }, "script sha256 is not valid"],
      [{ ...sampleBundle(), scripts: [{ path: "init.js", sha256: A, bytecode: "not base64!" }] }, "script bytecode must be base64"],
      [{ ...sampleBundle(), scripts: [{ path: "init.js", sha256: A, bytecode: BYTECODE, raw: "secret" }] }, "script must contain only path, sha256 and bytecode"],
      [{ ...sampleBundle(), scripts: [{ path: "other.js", sha256: A, bytecode: BYTECODE }] }, "scripts must include the entry"],
      [{ ...sampleBundle(), scripts: [
        { path: "init.js", sha256: A, bytecode: BYTECODE },
        { path: "init.js", sha256: A, bytecode: BYTECODE },
      ] }, "script paths must be unique"],
      [{ ...sampleBundle(), assets: "data.json" }, "assets must be an array"],
      [{ ...sampleBundle(), assets: [{ path: "../secret", text: "x" }] }, "asset path must be a relative path"],
      [{ ...sampleBundle(), assets: [{ path: "data.json", text: 1 }] }, "asset text must be a string"],
      [{ ...sampleBundle(), assets: [{ path: "data.json", text: "x", raw: true }] }, "asset must contain only path and text"],
      [{ ...sampleBundle(), assets: [
        { path: "data.json", text: "a" },
        { path: "data.json", text: "b" },
      ] }, "asset paths must be unique"],
      [{ ...sampleBundle(), at: new Date() }, "output must be a JSON value"],
      [{ ...sampleBundle(), manifest: { id: "alpha", at: undefined } }, "output must be a JSON value"],
    ];
    for (const [value, message] of cases) await expectRejected(methods.bundle.output, value, message);
  });

  test("the refused error data accepts only known refusal codes", async () => {
    for (const code of BUNDLE_REFUSAL_CODES) {
      await expectAccepted(methods.bundle.errors!.refused, { code });
    }
    await expectRejected(methods.bundle.errors!.refused, null, "error data must be an object");
    await expectRejected(methods.bundle.errors!.refused, {}, "code must be a bundle refusal code");
    await expectRejected(
      methods.bundle.errors!.refused,
      { code: "nope" },
      "code must be a bundle refusal code",
    );
    await expectRejected(
      methods.bundle.errors!.refused,
      { code: "hash_mismatch", extra: true },
      "error data must contain only code",
    );
  });
});
