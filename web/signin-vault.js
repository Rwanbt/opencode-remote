// Sign-in credential sealing for the packaged Android WebView.
//
// The Rune page keeps an opt-in persistent credential in localStorage under SIGNIN_KEY
// ('opencode-rune.signin'). In the packaged APK the origin-checked RuneNotify bridge exposes
// sealCredential/revealCredential backed by a dedicated Android Keystore AES-GCM key, so this
// module seals that ONE key into the same versioned envelope TaskWatchCrypto uses
// (v1:<base64 IV>:<base64 ciphertext+tag>). Every other localStorage key and all sessionStorage
// behavior stays plaintext and unchanged.
//
// This module is the single source of truth: web/signin-vault.ts inlines inlineSigninVault()
// into the emitted boot-auth.js, and the bun tests import readJson/writeJson directly, so the
// inlined code and the tested code are the exact same functions.
export const SIGNIN_KEY = 'opencode-rune.signin';
export const SIGNIN_SEALED_MARK = 'v1:';

// The bridge exists only in the packaged Android WebView. Feature-detect both native methods;
// any other page (desktop, non-Android, tests) keeps the original plaintext behavior.
export const signinBridge = () => {
  try {
    const bridge = globalThis.RuneNotify;
    if (!bridge || typeof bridge.sealCredential !== 'function' || typeof bridge.revealCredential !== 'function') return null;
    return bridge;
  } catch { return null; }
};

// Seals plaintext through the bridge, returning the versioned envelope or null on any error or
// invalid return value.
export const signinSeal = (plaintext) => {
  const bridge = signinBridge();
  if (!bridge) return null;
  try {
    const sealed = bridge.sealCredential(plaintext);
    return typeof sealed === 'string' && sealed.startsWith(SIGNIN_SEALED_MARK) ? sealed : null;
  } catch { return null; }
};

// Reveals an envelope through the bridge, returning plaintext or null on any error.
export const signinReveal = (sealed) => {
  const bridge = signinBridge();
  if (!bridge) return null;
  try {
    const plain = bridge.revealCredential(sealed);
    return typeof plain === 'string' ? plain : null;
  } catch { return null; }
};

export const readJson = (key, fallback) => {
  if (key !== SIGNIN_KEY || !signinBridge()) {
    try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback; } catch { return fallback; }
  }
  let raw = null;
  try { raw = localStorage.getItem(key); } catch { return fallback; }
  if (raw == null) return fallback;
  try {
    if (raw.startsWith(SIGNIN_SEALED_MARK)) {
      const plain = signinReveal(raw);
      if (plain == null) { try { localStorage.removeItem(key); } catch {} return fallback; }
      return JSON.parse(plain) ?? fallback;
    }
    // Legacy plaintext JSON: parse it and transparently re-write it sealed (removing plaintext).
    const value = JSON.parse(raw) ?? fallback;
    const sealed = signinSeal(JSON.stringify(value));
    if (sealed == null) { try { localStorage.removeItem(key); } catch {} return fallback; }
    try { localStorage.setItem(key, sealed); } catch {
      try { localStorage.removeItem(key); } catch {}
      return fallback;
    }
    return value;
  } catch {
    try { localStorage.removeItem(key); } catch {}
    return fallback;
  }
};

export const writeJson = (key, value) => {
  if (key !== SIGNIN_KEY || !signinBridge()) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
    return;
  }
  let sealed = null;
  try { sealed = signinSeal(JSON.stringify(value)); } catch { sealed = null; }
  if (sealed == null) { try { localStorage.removeItem(key); } catch {} return; }
  try { localStorage.setItem(key, sealed); } catch {
    try { localStorage.removeItem(key); } catch {}
  }
};

// Emits the self-contained source spliced into boot-auth.js in place of the original plaintext
// readJson/writeJson. SIGNIN_KEY is already declared by boot-auth.js, so it is not re-declared here.
export function inlineSigninVault() {
  return [
    `const SIGNIN_SEALED_MARK = ${JSON.stringify(SIGNIN_SEALED_MARK)};`,
    `const signinBridge = ${signinBridge.toString()};`,
    `const signinSeal = ${signinSeal.toString()};`,
    `const signinReveal = ${signinReveal.toString()};`,
    `export const readJson = ${readJson.toString()};`,
    `export const writeJson = ${writeJson.toString()};`,
  ].join('\n');
}

export const READ_WRITE_MARKER =
  `export const readJson = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback; } catch { return fallback; } };\n` +
  `export const writeJson = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };`;

// Replaces the original plaintext readJson/writeJson in a boot-auth.js source with the sealed
// versions. Fails fast when the expected source marker is missing (same precedent as web/form.ts).
export function patch(source) {
  if (source.split(READ_WRITE_MARKER).length !== 2) throw new Error('Unexpected Rune sign-in storage helpers');
  return source.replace(READ_WRITE_MARKER, inlineSigninVault());
}
