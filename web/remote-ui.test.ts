import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { collect } from "./remote-ui.js";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const bytes = Buffer.from("PSBC-test-only");
const hash = createHash("sha256").update(bytes).digest("hex");
const item = (id: string) => ({id, sourceHash: hash});
const bundle = (id: string) => ({
  ...item(id), version: 1, manifest: {id}, assets: [],
  scripts: [{path:"init.js", bytecode:bytes.toString("base64"), sha256:hash}],
});
const read = async (res: Response) => ({body: new Uint8Array(await res.arrayBuffer())});
const server = "https://example.invalid/prefix";
const auth = "Basic synthetic";
const yes = () => true;
function mock(items: string[], payload = bundle) {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(new Headers(init.headers).get("Authorization")).toBe(auth);
    const method = url.split("/").pop();
    expect(url).toBe(`${server}/api/rpc/rune.remote-ui/${method}`);
    const {input} = JSON.parse(String(init.body));
    calls.push(input.id ?? method);
    return Response.json({output: method === "list" ? {plugins:items.map(item)} : payload(input.id)});
  }) as unknown as typeof fetch;
  return calls;
}

test("a second plugin appears on next boot; a disabled plugin disappears", async () => {
  const ids = ["alpha"];
  mock(ids);
  const load = async () => (await collect(server, auth, read, yes, yes)).plugins.map(p => p.id);
  expect(await load()).toEqual(["alpha"]);
  ids.push("beta");
  expect(await load()).toEqual(["alpha","beta"]);
  ids.shift();
  expect(await load()).toEqual(["beta"]);
});

test("insecure or unauthenticated endpoints never receive requests", async () => {
  const calls = mock(["alpha"]);
  await collect("http://example.invalid", auth, read, yes, yes);
  await collect("http://127.0.0.1:8080", auth, read, yes, yes);
  await collect("https://evil@example.invalid", auth, read, yes, yes);
  await collect(server, "", read, yes, yes);
  await collect(server, auth, read, yes, () => false);
  expect(calls).toHaveLength(0);
});

test("refusal, corrupt bytecode, replaced id and duplicates are isolated", async () => {
  mock(["alpha","denied","corrupt","other","alpha","../bad"], id => {
    const data = bundle(id === "other" ? "wrong" : id);
    if (id === "corrupt") data.scripts[0].sha256 = "0".repeat(64);
    return data;
  });
  const result = await collect(server, auth, read, (_,id) => id !== "denied", yes);
  expect(Object.keys(result.accepted)).toEqual(["alpha"]);
  expect(result.plugins.map(p => p.id)).toEqual(["alpha"]);
});
test("changing server while consent is pending discards the old bundle", async () => {
  mock(["alpha", "beta"]);
  let active = true;
  const prompted: string[] = [];
  const result = await collect(server, auth, read, async (_, id) => {
    prompted.push(id);
    await Promise.resolve();
    active = false;
    return true;
  }, () => active);
  expect(prompted).toEqual(["alpha"]);
  expect(result.plugins).toEqual([]);
  expect(Object.keys(result.accepted)).toEqual([]);
});
