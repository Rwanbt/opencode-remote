import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { approve, collect, collectAll, collectSavedExtensions, extensionChange } from "./remote-ui.js";

const original = globalThis.fetch;
const originalDocument = (globalThis as any).document;
const originalLocalStorage = (globalThis as any).localStorage;
afterEach(() => {
  globalThis.fetch = original;
  if (originalDocument === undefined) delete (globalThis as any).document;
  else (globalThis as any).document = originalDocument;
  if (originalLocalStorage === undefined) delete (globalThis as any).localStorage;
  else (globalThis as any).localStorage = originalLocalStorage;
});

class FakeElement {
  tagName: string;
  children: FakeElement[] = [];
  attributes = new Map<string, string>();
  textContent = "";
  id = "";
  className = "";
  value = "";
  returnValue = "";
  autoReturnValue = "allow";
  onClose?: () => void;
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  append(...nodes: FakeElement[]) { this.children.push(...nodes); }
  addEventListener(type: string, listener: () => void) {
    if (type === "close") this.onClose = listener;
  }
  showModal() {
    this.returnValue = this.autoReturnValue;
    this.onClose?.();
  }
  remove() {}
  set innerHTML(_value: string) { throw new Error("innerHTML must not be used"); }
  get innerHTML() { return ""; }
}

function fakeDocument(returnValue = "allow") {
  const elements: FakeElement[] = [];
  const body = new FakeElement("body");
  return {
    body,
    elements,
    createElement(tag: string) {
      const element = new FakeElement(tag);
      element.autoReturnValue = returnValue;
      elements.push(element);
      return element;
    },
  };
}

function fakeStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem(key: string) { return values.get(key) ?? null; },
    setItem(key: string, value: string) { values.set(key, value); },
  };
}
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

test("offline startup loads extensions from saved HTTPS servers with per-server consent", async () => {
  const offline = "https://offline.invalid";
  const ready = "https://voice.invalid";
  const unavailable = "https://unavailable.invalid";
  const storage = fakeStorage();
  (globalThis as any).localStorage = storage;
  const saved = JSON.stringify({list: [
    {http: {url: offline, password: "startup"}},
    {http: {url: unavailable, password: "other"}},
    {http: {url: "http://insecure.invalid", password: "skip"}},
    {http: {url: `${ready}/`, password: "saved"}},
    {http: {url: ready, password: "duplicate"}},
  ]});
  storage.setItem("opencode.global.dat:server", saved);
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push(url);
    const origin = new URL(url).origin;
    expect(init.redirect).toBe("error");
    if (origin === unavailable) return new Response(null, {status: 401});
    expect(origin).toBe(ready);
    expect(new Headers(init.headers).get("Authorization")).toBe(`Basic ${btoa("opencode:saved")}`);
    const id = "local-voice-lab";
    return Response.json({output: url.endsWith("/list") ? {plugins: [item(id)]} : bundle(id)});
  }) as unknown as typeof fetch;
  const approvals: string[][] = [];
  const result = await collectSavedExtensions(offline, read, (origin, id) => {
    approvals.push([origin, id]);
    return true;
  }, yes);
  expect(result.plugins.map(plugin => plugin.id)).toEqual(["local-voice-lab"]);
  expect(approvals).toEqual([[ready, "local-voice-lab"]]);
  expect(calls).toHaveLength(3);
  expect(storage.getItem("opencode.global.dat:server")).toBe(saved);
});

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

test("saved servers add the extensions the launch server does not have", async () => {
  const other = "https://models.invalid";
  (globalThis as any).localStorage = fakeStorage();
  localStorage.setItem("opencode.global.dat:server", JSON.stringify({list: [{url: other, password: "synthetic"}]}));
  globalThis.fetch = (async (url: any, init: any) => {
    const theirs = String(url).startsWith(other);
    const ids = theirs ? ["shared", "local-ai"] : ["shared"];
    const output = String(url).endsWith("/list") ? {plugins: ids.map(item)} : bundle(JSON.parse(init.body).input.id);
    return new Response(JSON.stringify({output}));
  }) as any;
  const asked: string[] = [];
  const found = await collectAll(server, auth, read, async (from: string, id: string) => (asked.push(`${from} ${id}`), true), yes);
  expect(found.plugins.map(plugin => plugin.id)).toEqual(["shared", "local-ai"]);
  expect(found.inventory).toBe(`shared:${hash}`);
  expect(asked).toEqual([`${server} shared`, `${other} local-ai`]);
});

test("an extension that fails to load is not reported as a change on the PC", async () => {
  (globalThis as any).localStorage = fakeStorage();
  mock(["alpha", "broken"], id => id === "broken" ? {} : bundle(id));
  const found = await collectAll(server, auth, read, yes, yes);
  expect(found.plugins.map(plugin => plugin.id)).toEqual(["alpha"]);
  expect(found.inventory).toBe(`alpha:${hash},broken:${hash}`);
});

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

test("manifest details are passed to consent and displayed in the dialog", async () => {
  const manifest = {
    id: "alpha",
    name: "Alpha Tools",
    version: "1.2.3",
    description: "Adds useful desktop tools",
    contract: "1.19",
  };
  mock(["alpha"], () => ({...bundle("alpha"), manifest}));
  const prompts: any[] = [];
  const result = await collect(server, auth, read, (srv, id, digest, _current, details) => {
    prompts.push({srv, id, digest, details});
    return true;
  }, yes);
  expect(result.plugins.map(p => p.id)).toEqual(["alpha"]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0].details).toEqual({
    id: "alpha",
    name: "Alpha Tools",
    version: "1.2.3",
    description: "Adds useful desktop tools",
    contract: "1.19",
  });

  const doc = fakeDocument();
  const storage = fakeStorage();
  (globalThis as any).document = doc;
  (globalThis as any).localStorage = storage;
  expect(await approve(server, "alpha", prompts[0].digest, yes, prompts[0].details)).toBe(true);
  const texts = doc.elements.map(e => e.textContent);
  expect(texts).toContain("Charger cette extension ?");
  expect(texts).toContain("Alpha Tools");
  expect(texts).toContain("Identifiant : alpha");
  expect(texts).toContain("Version : 1.2.3");
  expect(texts).toContain("Contrat : 1.19");
  expect(texts).toContain("Description : Adds useful desktop tools");
  expect(texts).toContain(`Serveur : ${server}`);
  expect(texts).toContain(prompts[0].digest);
  expect(texts.some(t =>
    t.includes("s'exécute sous forme précompilée sur l'hôte de plugins de Rune") &&
    t.includes("sessions, serveur, fichiers, terminal, réseau, audio, secrets exposés par Rune") &&
    t.includes("extensions de bureau de confiance")
  )).toBe(true);
});

test("unchanged digest reuses consent and a changed digest prompts again", async () => {
  const doc = fakeDocument();
  const storage = fakeStorage();
  (globalThis as any).document = doc;
  (globalThis as any).localStorage = storage;
  const details = {id: "alpha", name: "Alpha", version: "1.0.0", description: undefined, contract: "1.19"};
  const first = "a".repeat(64);
  const changed = "b".repeat(64);
  const key = `rune.remote.consent:${JSON.stringify([server, "alpha"])}`;

  expect(await approve(server, "alpha", first, yes, details)).toBe(true);
  expect(doc.elements.filter(e => e.tagName === "DIALOG")).toHaveLength(1);
  expect(storage.getItem(key)).toBe(first);

  expect(await approve(server, "alpha", first, yes, details)).toBe(true);
  expect(doc.elements.filter(e => e.tagName === "DIALOG")).toHaveLength(1);

  expect(await approve(server, "alpha", changed, yes, details)).toBe(true);
  expect(doc.elements.filter(e => e.tagName === "DIALOG")).toHaveLength(2);
  expect(doc.elements.filter(e => e.tagName === "CODE").map(e => e.textContent))
    .toEqual([first, changed]);
  expect(storage.getItem(key)).toBe(changed);
});

test("HTML-special characters in manifest values render only as text", async () => {
  const doc = fakeDocument();
  (globalThis as any).document = doc;
  (globalThis as any).localStorage = fakeStorage();
  const hostile = `<img src=x onerror="alert('x')"><script>alert(1)</script>&"`;
  const details = {
    id: "alpha",
    name: hostile,
    version: `1.0.0-${hostile}`,
    description: `Description ${hostile}`,
    contract: "1.19",
  };
  expect(await approve(server, "alpha", "c".repeat(64), yes, details)).toBe(true);
  const tags = doc.elements.map(e => e.tagName);
  expect(tags).not.toContain("IMG");
  expect(tags).not.toContain("SCRIPT");
  const texts = doc.elements.map(e => e.textContent);
  expect(texts).toContain(hostile);
  expect(texts).toContain(`Version : 1.0.0-${hostile}`);
  expect(texts).toContain(`Description : Description ${hostile}`);
});

test("a PC that did not answer at boot is not reported as changed on its first answer", async () => {
  (globalThis as any).localStorage = fakeStorage();
  globalThis.fetch = (async () => new Response(null, {status: 503})) as any;
  const failed = await collectAll(server, auth, read, yes, yes);
  expect(failed.inventory).toBeUndefined();
  const first = extensionChange(failed.inventory, [item("alpha")]);
  expect(first).toEqual({baseline: `alpha:${hash}`, changed: false});
  const same = extensionChange(first.baseline, [item("alpha")]);
  expect(same.changed).toBe(false);
  expect(extensionChange(same.baseline, [item("alpha"), item("beta")]).changed).toBe(true);
  expect(extensionChange("", [item("alpha")]).changed).toBe(true);
});

function mirrorOf(ids: string[]) {
  const state = {asset: "one"};
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).endsWith("/list")) return Response.json({output: {plugins: ids.map(item), trustPolicy: "owner-mirror"}});
    const {id} = JSON.parse(init.body).input;
    return Response.json({output: {...bundle(id), assets: [{path: "data.json", text: state.asset}]}});
  }) as any;
  return state;
}

const dialogs = (doc: ReturnType<typeof fakeDocument>) => doc.elements.filter(e => e.tagName === "DIALOG").length;

test("a mirroring PC is trusted by one question, then its updates load without another", async () => {
  const doc = fakeDocument("allow");
  (globalThis as any).document = doc;
  (globalThis as any).localStorage = fakeStorage();
  const state = mirrorOf(["alpha", "beta"]);
  const first = await collect(server, auth, read, approve, yes);
  expect(first.plugins.map(plugin => plugin.id)).toEqual(["alpha", "beta"]);
  expect(dialogs(doc)).toBe(1);
  expect(localStorage.getItem(`rune.remote.trust:${server}`)).toBe("all");
  state.asset = "two";
  expect((await collect(server, auth, read, approve, yes)).plugins).toHaveLength(2);
  expect(dialogs(doc)).toBe(1);
});

test("declining to trust a mirroring PC keeps the question for each extension", async () => {
  const doc = fakeDocument("cancel");
  (globalThis as any).document = doc;
  (globalThis as any).localStorage = fakeStorage();
  mirrorOf(["alpha", "beta"]);
  expect((await collect(server, auth, read, approve, yes)).plugins).toEqual([]);
  expect(dialogs(doc)).toBe(3);
  expect(localStorage.getItem(`rune.remote.trust:${server}`)).toBe("each");
});

test("dismissing the trust question records nothing", async () => {
  const doc = fakeDocument("");
  (globalThis as any).document = doc;
  (globalThis as any).localStorage = fakeStorage();
  mirrorOf(["alpha"]);
  expect((await collect(server, auth, read, approve, yes)).plugins).toEqual([]);
  expect(localStorage.getItem(`rune.remote.trust:${server}`)).toBeNull();
});
