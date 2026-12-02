// Cache successful translation units and linked WASI programs in browser storage, independently of the worker lifetime.
import { Directory } from '../rust/wasi/index.js';

const STORE = 'objects';
const DISK_LIMIT = 32 * 1024 * 1024;
const ENTRY_LIMIT = 256;
const encoder = new TextEncoder();

async function digest(bytes) {
  const buffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
}

function database() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('zed-clang-objects-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE).createIndex('recent', ['saved', 'size']);
    let blocked = false;
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Clang object cache is busy.'));
    };
  });
}

export class ClangObjectCache {
  static async open(files, versions, target) {
    if (!globalThis.indexedDB || !globalThis.crypto?.subtle) return;
    try {
      // A new include can shadow a former match or change __has_include without
      // touching any previously opened file. Validate the entire filename set.
      const names = files.map(([path]) => path).sort();
      const namespace = await digest(encoder.encode(JSON.stringify([target, versions, names])));
      return new ClangObjectCache(await database(), files, namespace);
    } catch { /* Builds also work when browser storage is unavailable. */ }
  }

  constructor(db, files, namespace) {
    this.db = db;
    this.inputs = new Map(files);
    this.hashes = new Map();
    this.namespace = namespace;
  }

  close() {
    this.reads = undefined;
    this.db.close();
  }

  // Observe successful stats and opens, including nested directory descriptors.
  // This also captures binary inputs read by the assembler or preprocessor.
  observe(directory, prefix = '') {
    const lookup = directory.get_entry_for_path.bind(directory);
    directory.get_entry_for_path = path => {
      const result = lookup(path);
      if (!this.reads || !path.parts.length) return result;
      const absolute = prefix + '/' + path.parts.join('/');
      if (this.inputs.has(absolute)) this.reads.add(absolute);
      if (absolute === '/.zed-compiler' || absolute.startsWith('/.zed-compiler/')) this.volatile = true;
      if (result.entry instanceof Directory && !Object.hasOwn(result.entry, 'get_entry_for_path')) {
        this.observe(result.entry, absolute);
      }
      return result;
    };
  }

  fingerprint(path) {
    if (!this.hashes.has(path)) this.hashes.set(path, digest(this.inputs.get(path)));
    return this.hashes.get(path);
  }

  begin(source, flags) {
    this.key = [source, JSON.stringify(flags)];
    this.reads = new Set([source]);
    this.volatile = !this.inputs.has(source);
  }

  // The version covers the worker's built-in compile and link flags. The plan
  // covers the ordered project inputs and all user-configurable build options.
  async lookupProgram(cwd, plan, linkerVersion) {
    this.programKey = ['wasi-program-v1', cwd, JSON.stringify(plan), linkerVersion];
    this.programReads = new Set();
    this.key = this.programKey;
    return this.lookup();
  }

  finishTranslationUnit(hasDiagnostics) {
    if (this.volatile || hasDiagnostics) this.programReads = undefined;
    if (this.programReads) {
      for (const path of this.reads) this.programReads.add(path);
    }
  }

  async saveProgram(bytes) {
    if (!this.programReads) return;
    this.reads = this.programReads;
    this.volatile = false;
    this.key = this.programKey;
    await this.save(bytes);
  }

  observeSystemCalls(imports) {
    // Clock macros can be constructed through token pasting. Observe the
    // compiler's actual clock access, including expansions in SDK headers.
    const clock = imports.clock_time_get;
    imports.clock_time_get = (id, ...args) => {
      if (id === 0) this.volatile = true; // WASI realtime clock
      return clock(id, ...args);
    };
    const random = imports.random_get;
    imports.random_get = (...args) => {
      this.volatile = true;
      return random(...args);
    };
  }

  async lookup() {
    if (this.volatile) return;
    try {
      const entry = await new Promise((resolve, reject) => {
        const request = this.db.transaction(STORE).objectStore(STORE).get(this.key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      if (entry?.namespace !== this.namespace || !(entry.object instanceof Uint8Array)) return;
      for (const [path, hash] of entry.dependencies) {
        if (!this.inputs.has(path) || await this.fingerprint(path) !== hash) return;
      }
      if (this.reads) {
        for (const [path] of entry.dependencies) this.reads.add(path);
      }
      return entry.object;
    } catch { /* An unreadable entry is a cache miss. */ }
  }

  async save(object) {
    if (this.volatile || !object.length || object.length > DISK_LIMIT) return;
    try {
      const dependencies = [];
      for (const path of this.reads) dependencies.push([path, await this.fingerprint(path)]);
      const size = object.length + encoder.encode(JSON.stringify([this.key, dependencies])).length;
      if (size > DISK_LIMIT) return;
      await new Promise((resolve, reject) => {
        const tx = this.db.transaction(STORE, 'readwrite');
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        const store = tx.objectStore(STORE);
        // IndexedDB serializes the entire backing buffer, including unused capacity.
        store.put({ namespace: this.namespace, dependencies, object: object.slice(), size, saved: Date.now() }, this.key);
        let count = 0, bytes = 0;
        const prune = store.index('recent').openKeyCursor(null, 'prev');
        prune.onsuccess = () => {
          const cursor = prune.result;
          if (!cursor) return;
          bytes += cursor.key[1];
          if (++count > ENTRY_LIMIT || bytes > DISK_LIMIT) store.delete(cursor.primaryKey);
          cursor.continue();
        };
      });
    } catch { /* A quota or storage error must not interrupt the compiler. */ }
  }
}
