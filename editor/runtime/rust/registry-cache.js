// Each workspace keeps its resolved dependencies and their last successful build outputs.
const DATABASE = 'zed-rust-registry-analysis-v1';
const STORE = 'workspaces';
const encoder = new TextEncoder();

export function isCargoInput(path) {
  return /\/(?:Cargo\.toml|Cargo\.lock|\.cargo\/config(?:\.toml)?)$/.test(path);
}

async function digest(bytes) {
  const result = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(result, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function cargoFingerprint(root, files, resolvedLock, versions, workspace = root, externalManifests = [], workingDirectory = workspace) {
  const tools = ['cargo.wasm.gz', 'rustc.wasm.gz', 'clippy-driver.wasm.gz',
    'rust-sysroot.tar.gz', 'rust-host-sysroot.tar.gz'].map(name => versions[name]);
  if (tools.some(hash => !/^[a-f0-9]{64}$/.test(hash))) throw new Error('Rust toolchain version is unavailable.');
  const inputs = new Map();
  for (const [path, bytes] of files) {
    if (!path.startsWith(root + '/') || !isCargoInput(path)) continue;
    const config = path.match(/^(.*)\/\.cargo\/config(?:\.toml)?$/);
    const workspaceManifest = path.startsWith(workspace + '/') && path.endsWith('/Cargo.toml');
    const ancestorConfig = config && (workingDirectory === config[1] || workingDirectory.startsWith(config[1] + '/'));
    if (path === workspace + '/Cargo.lock' || workspaceManifest || ancestorConfig || externalManifests.includes(path)) {
      inputs.set(path, bytes);
    }
  }
  if (resolvedLock) inputs.set(...resolvedLock);
  const entries = [];
  for (const path of [...inputs.keys()].sort()) {
    entries.push([path.slice(root.length + 1), await digest(inputs.get(path))]);
  }
  return digest(encoder.encode(JSON.stringify([tools, entries])));
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE).createIndex('recent', ['saved', 'size']);
    request.onblocked = () => reject(new Error('Registry cache is busy.'));
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function analysisBytes({ libraries, links }) {
  const linksBytes = encoder.encode(JSON.stringify(links)).byteLength;
  return libraries.reduce((total, lib) =>
    total + (lib.env ? encoder.encode(JSON.stringify(lib.env)).byteLength : 0)
      + lib.files.reduce((sum, [, bytes]) => sum + bytes.byteLength, 0), linksBytes);
}

export async function saveRegistry(root, files, resolvedLock, { workspace, registry, manifests }, workingDirectory) {
  if (!globalThis.indexedDB || !resolvedLock || !registry) return;
  const { compilerManifest } = await import('../compiler/manifest.js');
  const base = root + workspace.slice('/workspace'.length);
  const external = manifests.map(relative => root + '/' + relative).filter(path => !path.startsWith(base + '/')).sort();
  const fingerprint = await cargoFingerprint(root, files, resolvedLock, await compilerManifest(), base, external, workingDirectory);
  const size = analysisBytes(registry);
  const db = await openDatabase();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error('Registry cache write was interrupted.'));
      const store = tx.objectStore(STORE);
      const key = [root, workspace, fingerprint, external, workingDirectory];
      const previous = IDBKeyRange.bound([root, workspace], [root, workspace, []]);
      store.delete(previous);
      if (!registry.links.length && !registry.libraries.length) return;
      store.put({ saved: Date.now(), size, registry }, key);
      // Bound disk use across workspaces without reading any crate sources.
      let bytes = 0;
      let count = 0;
      const prune = store.index('recent').openKeyCursor(null, 'prev');
      prune.onsuccess = () => {
        const cursor = prune.result;
        if (!cursor) return;
        bytes += cursor.key[1];
        if (++count > 32 || bytes > 32 * 1024 * 1024) store.delete(cursor.primaryKey);
        cursor.continue();
      };
    });
  } finally { db.close(); }
}

export async function restoreRegistries(project, files, accept) {
  if (!globalThis.indexedDB) return;
  const db = await openDatabase();
  try {
    const keys = await result(db.transaction(STORE).objectStore(STORE).getAllKeys());
    let versions;
    for (const key of keys) {
      const [root, workspace, fingerprint, external, workingDirectory] = key;
      if (root !== project && !root.startsWith(project + '/')) continue;
      const base = root + workspace.slice('/workspace'.length);
      if (!versions) {
        const { compilerManifest } = await import('../compiler/manifest.js');
        versions = await compilerManifest();
      }
      if (await cargoFingerprint(root, files, undefined, versions, base, external, workingDirectory) !== fingerprint) continue;
      const entry = await result(db.transaction(STORE).objectStore(STORE).get(key));
      if (entry) accept(root, workspace, entry.registry);
    }
  } finally { db.close(); }
}
