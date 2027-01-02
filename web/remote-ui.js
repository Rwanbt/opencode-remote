const hex = /^[a-f0-9]{64}$/;
const validId = /^[a-z][a-z0-9-]{0,63}$/;
const limit = 32 * 1024 * 1024;
// Paired servers whose owner explicitly mirrors every desktop-trusted plugin (list.trustPolicy).
// The phone still asks once per such PC: a server's own declaration is not the user's consent.
const ownerMirrorServers = new Set();
const sha = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  b => b.toString(16).padStart(2, "0")).join("");

async function rpc(server, authorization, readBody, signal, method, input, budget) {
  const url = `${server}/api/rpc/rune.remote-ui/${method}`;
  const response = await fetch(url, {
    method: "POST", credentials: "omit", redirect: "error", cache: "no-store", signal,
    headers: { Authorization: authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ input }),
  });
  if (!response.ok) throw new Error(`RPC ${method}: ${response.status}`);
  const result = await readBody(response, url, budget.remaining);
  if (result.exceeded || result.body.length > budget.remaining) throw new Error("Bundle too large");
  budget.remaining -= result.body.length;
  return JSON.parse(new TextDecoder().decode(result.body)).output;
}

export const inventoryKey = items => items.filter(i => i?.allowlisted !== false).map(i => `${i.id}:${i.sourceHash}`).sort().join(",");

// A PC that did not answer at boot has no baseline yet: its first answer is the baseline, not a change.
export function extensionChange(known, items) {
  const current = inventoryKey(items);
  if (known == null) return {baseline: current, changed: false};
  return {baseline: known, changed: current !== known};
}

async function verify(bundle, id, hash) {
  if (bundle?.version !== 1 || bundle.id !== id || bundle.sourceHash !== hash ||
      bundle.manifest?.id !== id || !Array.isArray(bundle.scripts) || !Array.isArray(bundle.assets) ||
      !bundle.scripts.some(s => s.path === (bundle.manifest.entry ?? "init.js"))) return false;
  for (const script of bundle.scripts) {
    const bytes = Uint8Array.from(atob(script.bytecode), c => c.charCodeAt(0));
    if (String.fromCharCode(...bytes.slice(0, 4)) !== "PSBC" || await sha(bytes) !== script.sha256) return false;
  }
  return true;
}

async function fetchBundles(server, authorization, readBody, current) {
  const pending = new Map();
  const target = new URL(server);
  const usb = target.protocol === "http:" && target.hostname === "127.0.0.1" && target.port === "18792";
  if ((!usb && target.protocol !== "https:") || target.username || target.password || target.search ||
      target.hash || !authorization || !current()) return pending;
  const budget = {remaining: limit};
  const call = (signal, method, input) => rpc(server, authorization, readBody, signal, method, input, budget);
  const list = await call(AbortSignal.timeout(8000), "list", {});
  if (!Array.isArray(list?.plugins)) throw new Error("Invalid inventory");
  pending.inventory = inventoryKey(list.plugins);
  if (list.trustPolicy === "owner-mirror") ownerMirrorServers.add(server);
  else ownerMirrorServers.delete(server);
  // Bundles run to several megabytes, which a phone does not fetch in the time an inventory takes.
  const signal = AbortSignal.timeout(30000);
  for (const item of list.plugins.slice(0, 16)) {
    if (!current() || signal.aborted) break;
    if (item?.allowlisted === false) continue;
    const {id, sourceHash} = item ?? {};
    if (typeof id !== "string" || !validId.test(id) || typeof sourceHash !== "string" ||
        !hex.test(sourceHash) || pending.has(id)) continue;
    try {
      const bundle = await call(signal, "bundle", {id, sourceHash});
      if (!await verify(bundle, id, sourceHash) || !current()) continue;
      // Bind acceptance to actual compiled bytes as well as the server and source revision.
      const digest = await sha(new TextEncoder().encode(JSON.stringify(bundle)));
      pending.set(id, {bundle, digest});
    } catch (error) {
      console.warn("Rune Remote: extension ignorée", id, String(error));
    }
  }
  return pending;
}

async function acceptBundles(catalogues, consent, current) {
  const plugins = [];
  const accepted = Object.create(null);
  // Keep the consent dialogs sequential, including when catalogues are fetched concurrently.
  for (const {server, pending} of catalogues) {
    for (const [id, {bundle, digest}] of pending) {
      if (!current() || plugins.length === 16) return {plugins, accepted};
      if (accepted[id]) continue;
      const details = describeManifest(id, bundle);
      if (!await consent(server, id, digest, current, details) || !current()) continue;
      accepted[id] = bundle.sourceHash;
      plugins.push(bundle);
    }
  }
  return {plugins, accepted};
}

export async function collect(server, authorization, readBody, consent, current) {
  const pending = await fetchBundles(server, authorization, readBody, current);
  return acceptBundles([{server, pending}], consent, current);
}

function savedExtensionSources(startupServer) {
  const sources = new Map();
  const saved = JSON.parse(localStorage.getItem("opencode.global.dat:server") ?? "{}");
  if (!Array.isArray(saved?.list)) return sources;
  for (const entry of saved.list) {
    const http = entry?.http ?? entry;
    if (typeof http?.url !== "string" || typeof http.password !== "string" || !http.password) continue;
    let url;
    try { url = new URL(http.url); } catch { continue; }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) continue;
    const server = url.href.replace(/\/+$/, "");
    if (server === startupServer || sources.has(server)) continue;
    const username = typeof http.username === "string" && http.username.trim() || "opencode";
    const bytes = new TextEncoder().encode(`${username}:${http.password}`);
    sources.set(server, `Basic ${btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""))}`);
    if (sources.size === 4) break;
  }
  return sources;
}

async function savedCatalogues(startupServer, readBody, current) {
  const matching = await Promise.allSettled(Array.from(savedExtensionSources(startupServer),
    async ([server, authorization]) => ({
      server, pending: await fetchBundles(server, authorization, readBody, current),
    })));
  return matching.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
}

export async function collectSavedExtensions(startupServer, readBody, consent, current) {
  return acceptBundles(await savedCatalogues(startupServer, readBody, current), consent, current);
}

// The launch server comes first; the other saved ones add the extensions it does not have,
// such as those of the computer that runs local models.
export async function collectAll(server, authorization, readBody, consent, current) {
  const [launch, saved] = await Promise.allSettled([
    fetchBundles(server, authorization, readBody, current),
    savedCatalogues(server, readBody, current),
  ]);
  if (launch.status === "rejected") console.warn("Rune Remote: catalogue du serveur indisponible");
  const own = launch.status === "fulfilled" ? launch.value : new Map();
  const result = await acceptBundles(
    [{server, pending: own}, ...(saved.status === "fulfilled" ? saved.value : [])], consent, current);
  return {...result, inventory: own.inventory};
}

const textValue = value => typeof value === "string" && value.trim() ? value : null;

export function describeManifest(id, bundle) {
  const manifest = bundle?.manifest ?? {};
  return {
    id,
    name: textValue(manifest.name) ?? id,
    version: textValue(manifest.version),
    description: textValue(manifest.description),
    contract: textValue(manifest.contract) ?? textValue(bundle?.contract),
  };
}

// All manifest and plugin-provided values are assigned with textContent, never parsed as HTML.
export function createConsentDialog(doc, {server, id, digest, name, version, description, contract}) {
  const dialog = doc.createElement("dialog");
  dialog.id = "extension";
  dialog.className = "box";
  dialog.setAttribute("aria-labelledby", "extension-title");
  const form = doc.createElement("form");
  form.setAttribute("method", "dialog");
  form.setAttribute("tabindex", "-1");
  form.setAttribute("autofocus", "");
  const title = doc.createElement("h2");
  title.id = "extension-title";
  title.textContent = "Charger cette extension ?";
  const displayName = doc.createElement("strong");
  displayName.textContent = name || id;
  form.append(title, displayName);
  const row = (label, value) => {
    const p = doc.createElement("p");
    p.textContent = `${label} : ${value}`;
    form.append(p);
    return p;
  };
  row("Identifiant", id);
  if (version) row("Version", version);
  if (contract) row("Contrat", contract);
  if (description) row("Description", description);
  row("Serveur", server);
  const digestLabel = doc.createElement("p");
  digestLabel.textContent = "Empreinte du paquet :";
  const digestCode = doc.createElement("code");
  digestCode.textContent = digest;
  const warning = doc.createElement("p");
  warning.className = "extension-warning";
  warning.textContent = "Cette extension s'exécute sous forme précompilée sur l'hôte de plugins de Rune, avec les mêmes privilèges de services hôtes que toute extension Rune (sessions, serveur, fichiers, terminal, réseau, audio, secrets exposés par Rune). Ne chargez ici que des extensions de bureau de confiance que vous acceptez explicitement.";
  const actions = doc.createElement("div");
  actions.className = "actions";
  const cancel = doc.createElement("button");
  cancel.className = "quiet";
  cancel.value = "cancel";
  cancel.textContent = "Annuler";
  const allow = doc.createElement("button");
  allow.value = "allow";
  allow.textContent = "Charger";
  actions.append(cancel, allow);
  form.append(digestLabel, digestCode, warning, actions);
  dialog.append(form);
  return dialog;
}

export function createTrustDialog(doc, server) {
  const dialog = doc.createElement("dialog");
  dialog.id = "extension";
  dialog.className = "box";
  dialog.setAttribute("aria-labelledby", "extension-title");
  const form = doc.createElement("form");
  form.setAttribute("method", "dialog");
  form.setAttribute("tabindex", "-1");
  form.setAttribute("autofocus", "");
  const title = doc.createElement("h2");
  title.id = "extension-title";
  title.textContent = "Faire confiance aux extensions de ce PC ?";
  const address = doc.createElement("p");
  address.textContent = `Serveur : ${server}`;
  const warning = doc.createElement("p");
  warning.className = "extension-warning";
  warning.textContent = "Toutes les extensions de ce PC, et leurs futures mises à jour, seront chargées sans autre question, avec accès à vos sessions, fichiers, terminal, réseau, audio et aux secrets exposés par Rune. N'acceptez que pour votre propre PC.";
  const actions = doc.createElement("div");
  actions.className = "actions";
  const each = doc.createElement("button");
  each.className = "quiet";
  each.value = "cancel";
  each.textContent = "Une par une";
  const all = doc.createElement("button");
  all.value = "allow";
  all.textContent = "Tout accepter";
  actions.append(each, all);
  form.append(title, address, warning, actions);
  dialog.append(form);
  return dialog;
}

// The button's value, or "" when the dialog is dismissed without choosing.
async function answer(dialog) {
  document.body.append(dialog);
  try {
    const closed = new Promise(resolve => dialog.addEventListener("close", resolve, {once:true}));
    dialog.showModal();
    await closed;
    return dialog.returnValue;
  } finally {
    dialog.remove();
  }
}

async function trustsPc(server, current) {
  const key = `rune.remote.trust:${server}`;
  const saved = localStorage.getItem(key);
  if (saved) return saved === "all";
  const choice = await answer(createTrustDialog(document, server));
  if (!choice || !current()) return false;
  localStorage.setItem(key, choice === "allow" ? "all" : "each");
  return choice === "allow";
}

export async function approve(server, id, digest, current, details) {
  const key = `rune.remote.consent:${JSON.stringify([server, id])}`;
  if (localStorage.getItem(key) === digest) return true;
  if (ownerMirrorServers.has(server) && await trustsPc(server, current)) {
    localStorage.setItem(key, digest);
    return true;
  }
  if (!current()) return false;
  const dialog = createConsentDialog(document, {
    server, id, digest,
    name: details?.name ?? id,
    version: details?.version,
    description: details?.description,
    contract: details?.contract,
  });
  if (await answer(dialog) !== "allow" || !current()) return false;
  localStorage.setItem(key, digest);
  return true;
}

// Android task notifications: tell the shell which server to watch and whether a task runs.
function watchTasks(server, authorization, current) {
  const bridge = globalThis.RuneNotify;
  if (!bridge || !current()) return;
  bridge.watch(server, authorization);
  const tick = async () => {
    if (!current()) return;
    try {
      const r = await fetch(`${server}/api/session/active`, {credentials: "omit", redirect: "error", cache: "no-store", headers: {Authorization: authorization}});
      if (r.ok) bridge.busy(Object.keys((await r.json()).data ?? {}).length > 0);
    } catch {}
    setTimeout(tick, document.hidden ? 15000 : 4000);
  };
  tick();
}

// New, updated or removed desktop extensions: offer a reload (Rune reads its bundles at boot).
// `known` is what the PC listed at boot, not what was loaded: a declined or failed one is no change.
function watchExtensions(server, authorization, readBody, current, known) {
  let shown = false;
  let baseline = known;
  const tick = async () => {
    if (!current() || shown) return;
    if (!document.hidden) {
      try {
        const budget = {remaining: 1 << 20};
        const list = await rpc(server, authorization, readBody, AbortSignal.timeout(8000), "list", {}, budget);
        if (!Array.isArray(list?.plugins)) throw new Error("Invalid inventory");
        const change = extensionChange(baseline, list.plugins);
        baseline = change.baseline;
        if (change.changed && current()) {
          shown = true;
          const bar = document.createElement("div");
          bar.id = "extensions-update";
          bar.className = "box";
          bar.setAttribute("role", "status");
          bar.innerHTML = `<span>Extensions du PC modifiées</span><div class="actions"><button type="button" class="quiet">Plus tard</button><button type="button">Recharger</button></div>`;
          const [later, reload] = bar.querySelectorAll("button");
          later.onclick = () => bar.remove();
          reload.onclick = () => location.reload();
          document.body.append(bar);
          return;
        }
      } catch {}
    }
    setTimeout(tick, 60000);
  };
  setTimeout(tick, 60000);
}

async function offerUpdate(server, authorization, readBody, current) {
  try {
    const installed = globalThis.RuneNotify?.versionCode?.() ?? 0;
    const info = await rpc(server, authorization, readBody, AbortSignal.timeout(8000), "appVersion", {}, {remaining: 4096});
    if (!info?.available || !(info.versionCode > installed) || !current()) return;
    if (localStorage.getItem("rune.remote.dismissedVersion") === String(info.versionCode)) return;
    const url = new URL(info.url);
    if (url.protocol !== "https:") return;
    const bar = document.createElement("div");
    bar.id = "extensions-update";
    bar.className = "box";
    bar.setAttribute("role", "status");
    bar.innerHTML = `<span></span><div class="actions"><button type="button" class="quiet">Plus tard</button><button type="button">Télécharger</button></div>`;
    bar.querySelector("span").textContent = `Mise à jour disponible · ${String(info.versionName ?? info.versionCode)}`;
    const [later, get] = bar.querySelectorAll("button");
    later.onclick = () => { localStorage.setItem("rune.remote.dismissedVersion", String(info.versionCode)); bar.remove(); };
    get.onclick = () => { location.href = url.href; };
    document.body.append(bar);
  } catch {}
}

export async function prepare(server, authorization, readBody, current) {
  offerUpdate(server, authorization, readBody, current);
  watchTasks(server, authorization, current);
  globalThis.__runeRemotePlugins = "[]";
  globalThis.__runeRemoteAccepted = "{}";
  try {
    const {plugins, accepted, inventory} = await collectAll(server, authorization, readBody, approve, current);
    if (!current()) return;
    globalThis.__runeRemotePlugins = JSON.stringify(plugins);
    globalThis.__runeRemoteAccepted = JSON.stringify(accepted);
    watchExtensions(server, authorization, readBody, current, inventory);
  } catch {
    console.warn("Rune Remote: catalogue indisponible, démarrage sans extensions distantes");
  }
}

// An offline launch server does not prevent Rune from opening sessions on saved servers.
// Load extensions from those authenticated connections without changing the launch server.
export async function prepareSavedExtensions(server, readBody, current) {
  globalThis.__runeRemotePlugins = "[]";
  globalThis.__runeRemoteAccepted = "{}";
  try {
    const {plugins, accepted} = await collectSavedExtensions(server, readBody, approve, current);
    if (!current()) return;
    globalThis.__runeRemotePlugins = JSON.stringify(plugins);
    globalThis.__runeRemoteAccepted = JSON.stringify(accepted);
  } catch {
    console.warn("Rune Remote: catalogue des serveurs enregistrés indisponible");
  }
}
