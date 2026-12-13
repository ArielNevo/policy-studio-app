// The visitor's private back end: Python (Pyodide) with the app's own API, engines and an SQLite database.
// Everything is loaded from this site's own address, and the workspace is stored only in this browser (ADR-014).
const BASE = new URL("./", self.location.href).href;
const STORE = "ps-workspace";
const LOCK = "ps-workspace-lock";
const DB_PATH = "/work/policy_studio.db";
const ARTIFACTS = "/work/artifacts";

let py = null;
let backend = null;
let manifest = null;
let saveChain = Promise.resolve();

const post = (m, t) => self.postMessage(m, t || []);

/* ---------- files of the runtime: kept in the browser cache, counted for the progress bar ---------- */
let loaded = 0;
const realFetch = self.fetch.bind(self);
async function cachedFetch(input, init) {
  const url = typeof input === "string" ? input : input.url || String(input);
  if (!url.startsWith(BASE) || url.endsWith("manifest.json")) return realFetch(input, init);
  let cache = null;
  try {
    cache = await caches.open(`ps-runtime-${manifest.version}`);
    const hit = await cache.match(url);
    if (hit) {
      loaded += manifest.files[url.slice(BASE.length)] || 0;
      post({ type: "progress", loaded, total: manifest.total });
      return hit;
    }
  } catch {
    cache = null; // private windows may refuse the cache; loading still works
  }
  const res = await realFetch(url);
  if (!res.ok || !res.body) return res;
  const chunks = [];
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    post({ type: "progress", loaded: Math.min(loaded, manifest.total), total: manifest.total });
  }
  const blob = new Blob(chunks);
  const headers = { "content-type": res.headers.get("content-type") || "application/octet-stream" };
  if (cache) cache.put(url, new Response(blob, { headers })).catch(() => {});
  return new Response(blob, { headers });
}

async function dropOldCaches() {
  try {
    for (const k of await caches.keys()) if (k.startsWith("ps-runtime-") && k !== `ps-runtime-${manifest.version}`) await caches.delete(k);
  } catch {
    /* nothing to clean */
  }
}

/* ---------- the workspace in IndexedDB ---------- */
function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(STORE, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("files");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function tx(mode, fn) {
  const db = await idb();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction("files", mode);
      const out = fn(t.objectStore("files"));
      t.oncomplete = () => resolve(out && "result" in out ? out.result : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}
const load = (k) => tx("readonly", (s) => s.get(k));
const keys = () => tx("readonly", (s) => s.getAllKeys());

const exists = (p) => py.FS.analyzePath(p).exists;
const artifactNames = () => (exists(ARTIFACTS) ? py.FS.readdir(ARTIFACTS).filter((n) => n.endsWith(".docx")) : []);
const stored = new Set();

async function save() {
  const bytes = py.FS.readFile(DB_PATH);
  const list = backend.recent_files();
  const index = list.toJs({ dict_converter: Object.fromEntries });
  list.destroy();
  const fresh = artifactNames().filter((n) => !stored.has(n));
  await tx("readwrite", (s) => {
    s.put(bytes, "db");
    for (const n of fresh) s.put(py.FS.readFile(`${ARTIFACTS}/${n}`), `artifact:${n}`);
    s.put(index, "index"); // titles for the home page, which does not start Python
    s.put({ savedAt: new Date().toISOString(), version: manifest.version }, "meta");
  });
  fresh.forEach((n) => stored.add(n));
}

async function restoreWorkspace() {
  const bytes = await load("db").catch(() => null);
  if (!bytes) return false;
  py.FS.mkdirTree(ARTIFACTS);
  py.FS.writeFile(DB_PATH, bytes);
  for (const k of await keys()) {
    if (typeof k !== "string" || !k.startsWith("artifact:")) continue;
    const n = k.slice("artifact:".length);
    py.FS.writeFile(`${ARTIFACTS}/${n}`, await load(k));
    stored.add(n);
  }
  return true;
}

/* ---------- start ---------- */
function holdLock() {
  // one open workspace at a time: two tabs writing the same database would overwrite each other
  return new Promise((resolve) => {
    if (!self.navigator.locks) return resolve(true);
    navigator.locks.request(LOCK, { ifAvailable: true }, (lock) => {
      resolve(!!lock);
      return lock ? new Promise(() => {}) : undefined; // kept until this tab closes
    });
  });
}

let starting = null;
async function start() {
  if (!(await holdLock())) throw Object.assign(new Error("locked"), { code: "locked" });
  manifest = await (await realFetch(`${BASE}manifest.json`, { cache: "no-cache" })).json();
  self.fetch = cachedFetch;
  const { loadPyodide } = await import(`${BASE}pyodide/pyodide.mjs`);
  py = await loadPyodide({ indexURL: `${BASE}pyodide/`, packageBaseUrl: `${BASE}pyodide/`, stdout: () => {}, stderr: () => {} });
  await py.loadPackage(manifest.packages, { messageCallback: () => {}, checkIntegrity: true });
  py.unpackArchive(await (await cachedFetch(`${BASE}app.zip`)).arrayBuffer(), "zip", { extractDir: "/app" });
  post({ type: "stage", stage: "opening" });
  py.FS.mkdirTree("/work");
  const returning = await restoreWorkspace();
  py.runPython("import sys; sys.path.insert(0, '/app')");
  backend = py.pyimport("policy_browser");
  const info = backend.boot();
  info.destroy?.();
  await save();
  dropOldCaches();
  return { returning };
}

async function request({ method, path, headers, body, rendered }) {
  if (/\/evidence\/upload$/.test(path)) await py.loadPackage(manifest.uploadPackages, { messageCallback: () => {} });
  const h = py.toPy(headers || {});
  const res = await backend.handle(method, path, h, body ? py.toPy(new Uint8Array(body)) : undefined, rendered ? py.toPy(new Uint8Array(rendered)) : undefined);
  h.destroy();
  const out = res.toJs({ dict_converter: Object.fromEntries });
  res.destroy();
  if (out.pending) return { pending: out.pending };
  if (method !== "GET" && out.status < 500) {
    saveChain = saveChain.catch(() => {}).then(save);
    await saveChain; // "saved" on the screen is said only after the browser stored it
  }
  const bytes = out.body instanceof Uint8Array ? out.body : new Uint8Array(out.body || []);
  return { status: out.status, headers: out.headers, body: bytes.slice().buffer };
}

async function importWorkspace(bytes) {
  py.FS.writeFile("/work/incoming.db", new Uint8Array(bytes));
  const ok = backend.looks_like_workspace("/work/incoming.db");
  if (!ok) {
    py.FS.unlink("/work/incoming.db");
    throw Object.assign(new Error("not a workspace"), { code: "bad_backup" });
  }
  py.FS.writeFile(DB_PATH, py.FS.readFile("/work/incoming.db"));
  py.FS.unlink("/work/incoming.db");
  backend.boot().destroy?.();
  await save();
}

async function clearWorkspace() {
  await tx("readwrite", (s) => s.clear());
  for (const n of artifactNames()) py.FS.unlink(`${ARTIFACTS}/${n}`);
  stored.clear();
  if (exists(DB_PATH)) py.FS.unlink(DB_PATH);
  backend.boot().destroy?.();
  await save();
}

const OPS = {
  start: () => (starting ||= start().catch((e) => ((starting = null), Promise.reject(e)))),
  request,
  export: async () => ({ bytes: py.FS.readFile(DB_PATH).slice().buffer }),
  import: ({ bytes }) => importWorkspace(bytes),
  clear: clearWorkspace,
};

let queue = Promise.resolve(); // one request at a time: there is one database and no threads
self.onmessage = ({ data }) => {
  const { id, op, args } = data;
  const run = async () => {
    try {
      const result = await OPS[op](args || {});
      const t = [result?.body, result?.bytes].filter((x) => x instanceof ArrayBuffer);
      post({ type: "reply", id, result }, t);
    } catch (e) {
      post({ type: "reply", id, error: { code: e.code || "runtime", message: String(e.message || e).slice(-600) } });
    }
  };
  queue = queue.then(run);
};
