import { afterEach, expect, test } from "bun:test";
import {
  READ_WRITE_MARKER,
  SIGNIN_KEY,
  inlineSigninVault,
  patch,
  readJson,
  writeJson,
} from "./signin-vault.js";

type Store = {
  map: Map<string, string>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  failNextSet?: () => void;
};

function fakeStorage(): Store {
  const map = new Map<string, string>();
  const store: Store = {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      if (store.failNextSet) { store.failNextSet = undefined; throw new Error("quota"); }
      map.set(key, value);
    },
    removeItem: (key) => { map.delete(key); },
  };
  return store;
}

type Bridge = { sealCredential(s: string): string | null; revealCredential(s: string): string | null };

// Reversible fake bridge (base64, like the real AES-GCM envelope) so the raw token never appears
// in the stored value, plus failure switches to simulate Keystore errors.
function installBridge(opts: { sealFails?: boolean; revealFails?: boolean } = {}): Bridge {
  const bridge: Bridge = {
    sealCredential: (plain: string) => {
      if (opts.sealFails) return null;
      return "v1:" + Buffer.from(plain, "utf8").toString("base64");
    },
    revealCredential: (envelope: string) => {
      if (opts.revealFails) return null;
      if (typeof envelope !== "string" || !envelope.startsWith("v1:")) return null;
      try { return Buffer.from(envelope.slice(3), "base64").toString("utf8"); } catch { return null; }
    },
  };
  (globalThis as any).RuneNotify = bridge;
  return bridge;
}

const originalRuneNotify = (globalThis as any).RuneNotify;
const originalLocalStorage = (globalThis as any).localStorage;
afterEach(() => {
  if (originalRuneNotify === undefined) delete (globalThis as any).RuneNotify;
  else (globalThis as any).RuneNotify = originalRuneNotify;
  if (originalLocalStorage === undefined) delete (globalThis as any).localStorage;
  else (globalThis as any).localStorage = originalLocalStorage;
});

function setStorage(store: Store) { (globalThis as any).localStorage = store; }

const server = "https://server.example.test";
const token = "Basic " + Buffer.from("super-secret-token").toString("base64");
const page = { [server]: token };
const DECLINED = "opencode-rune.signin-declined";

test("patch fails fast when the expected readJson/writeJson source is missing", () => {
  expect(() => patch("// unrelated source without the storage helpers")).toThrow(/Unexpected Rune sign-in storage helpers/);
  // A near-miss (only the readJson line) must still fail.
  expect(() => patch(READ_WRITE_MARKER.split("\n")[0])).toThrow(/Unexpected Rune sign-in storage helpers/);
});

test("patch replaces the plaintext helpers with the tested implementations", () => {
  const source = `export const SIGNIN_KEY = 'opencode-rune.signin';\n${READ_WRITE_MARKER}\n`;
  const out = patch(source);
  expect(out).toContain("sealCredential");
  expect(out).toContain("revealCredential");
  expect(out).not.toContain("JSON.stringify(value)); } catch {}");
  expect(out).toContain("export const readJson =");
  expect(out).toContain("export const writeJson =");
  // The inlined code is byte-for-byte the tested functions' source.
  expect(inlineSigninVault()).toContain(readJson.toString());
  expect(inlineSigninVault()).toContain(writeJson.toString());
});

test("without the bridge, readJson/writeJson keep the original plaintext behavior", () => {
  const store = fakeStorage();
  setStorage(store);
  writeJson(SIGNIN_KEY, page);
  expect(store.getItem(SIGNIN_KEY)).toBe(JSON.stringify(page));
  expect(store.getItem(SIGNIN_KEY)).toContain(server);
  expect(store.getItem(SIGNIN_KEY)).toContain(token);
  expect(readJson(SIGNIN_KEY, {})).toEqual(page);
  // Other keys (e.g. the DECLINED_KEY array) stay plaintext and round-trip.
  writeJson(DECLINED, [server]);
  expect(JSON.parse(store.getItem(DECLINED)!)).toEqual([server]);
  expect(readJson(DECLINED, [])).toEqual([server]);
});

test("with the bridge, writeJson stores only a sealed envelope and no raw token", () => {
  const store = fakeStorage();
  setStorage(store);
  installBridge();
  writeJson(SIGNIN_KEY, page);
  const raw = store.getItem(SIGNIN_KEY);
  expect(raw).toMatch(/^v1:/);
  expect(raw).not.toContain(server);
  expect(raw).not.toContain(token);
  expect(raw).not.toContain("super-secret-token");
});

test("with the bridge, readJson decrypts the sealed envelope", () => {
  const store = fakeStorage();
  setStorage(store);
  installBridge();
  writeJson(SIGNIN_KEY, page);
  expect(readJson(SIGNIN_KEY, {})).toEqual(page);
});

test("legacy plaintext is transparently sealed and removed on read", () => {
  const store = fakeStorage();
  setStorage(store);
  installBridge();
  store.setItem(SIGNIN_KEY, JSON.stringify(page));
  expect(readJson(SIGNIN_KEY, {})).toEqual(page);
  const raw = store.getItem(SIGNIN_KEY)!;
  expect(raw).toMatch(/^v1:/);
  expect(raw).not.toContain(server);
  expect(raw).not.toContain(token);
  expect(readJson(SIGNIN_KEY, {})).toEqual(page);
});

test("a sealed value that fails to decrypt is cleared and returns the fallback", () => {
  const store = fakeStorage();
  setStorage(store);
  installBridge();
  writeJson(SIGNIN_KEY, page);
  store.setItem(SIGNIN_KEY, "v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  expect(readJson(SIGNIN_KEY, {})).toEqual({});
  expect(store.getItem(SIGNIN_KEY)).toBeNull();

  const failing = fakeStorage();
  setStorage(failing);
  installBridge();
  writeJson(SIGNIN_KEY, page);
  installBridge({ revealFails: true });
  expect(readJson(SIGNIN_KEY, {})).toEqual({});
  expect(failing.getItem(SIGNIN_KEY)).toBeNull();
});

test("a sealing failure removes the key and never writes plaintext", () => {
  const store = fakeStorage();
  setStorage(store);
  installBridge();
  writeJson(SIGNIN_KEY, page);
  expect(store.getItem(SIGNIN_KEY)).toMatch(/^v1:/);

  installBridge({ sealFails: true });
  writeJson(SIGNIN_KEY, page);
  expect(store.getItem(SIGNIN_KEY)).toBeNull();
});

test("a sealing result that is not a valid envelope is rejected", () => {
  const store = fakeStorage();
  setStorage(store);
  installBridge();
  (globalThis as any).RuneNotify = { sealCredential: () => "not-an-envelope", revealCredential: () => null };
  writeJson(SIGNIN_KEY, page);
  expect(store.getItem(SIGNIN_KEY)).toBeNull();
});

test("storage write failure clears credentials and never leaves legacy plaintext", () => {
  const store = fakeStorage();
  setStorage(store);
  installBridge();
  writeJson(SIGNIN_KEY, page);
  expect(store.getItem(SIGNIN_KEY)).toMatch(/^v1:/);

  store.failNextSet = () => {};
  writeJson(SIGNIN_KEY, page);
  expect(store.getItem(SIGNIN_KEY)).toBeNull();

  // Legacy plaintext migration whose sealed write fails must clear the plaintext key and
  // return the fallback rather than preserving a plaintext credential.
  store.map.set(SIGNIN_KEY, JSON.stringify(page));
  store.failNextSet = () => {};
  expect(readJson(SIGNIN_KEY, {})).toEqual({});
  expect(store.getItem(SIGNIN_KEY)).toBeNull();
});

test("legacy plaintext read with a sealing failure clears the plaintext key", () => {
  const store = fakeStorage();
  setStorage(store);
  installBridge({ sealFails: true });
  store.map.set(SIGNIN_KEY, JSON.stringify(page));
  expect(readJson(SIGNIN_KEY, {})).toEqual({});
  expect(store.getItem(SIGNIN_KEY)).toBeNull();
});
