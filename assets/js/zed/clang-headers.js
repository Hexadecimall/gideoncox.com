import { CLANGD_VERSION, SDK_ROOT, sdkSourcePath } from '../../../editor/runtime/clangd/sdk-paths.js';

// Zed opens external definitions as invisible worktrees. Only headers actually
// opened in the editor need to survive a reload after the worker shuts down.
export class ClangHeaders {
  constructor(query, caches = globalThis.caches) {
    this.query = query;
    this.caches = caches;
    this.inodes = new Map();
    this.files = new Map();
    this.memory = new Map();
  }

  async openCache() {
    this.cache ??= (async () => {
      const cache = await this.caches?.open('zed-clangd-headers-' + CLANGD_VERSION);
      for (const key of await cache?.keys() ?? []) {
        const path = decodeURIComponent(new URL(key.url).pathname);
        if (sdkSourcePath(path)) this.files.set(path, undefined);
      }
      return cache;
    })().catch(() => undefined);
    return this.cache;
  }

  async fs(operation, args) {
    const directoryLookup = args.path?.endsWith('/');
    const path = directoryLookup ? args.path.slice(0, -1) : args.path;
    const source = sdkSourcePath(path);
    if (!['metadata', 'canonicalize', 'read_dir', 'read'].includes(operation)) throw new Error('Clang SDK headers are read-only.');
    if (!source) {
      if (operation === 'metadata') return null;
      throw new Error('Invalid Clang SDK path.');
    }
    const cache = await this.openCache();
    const url = path.split('/').map(encodeURIComponent).join('/');
    if (operation === 'read') {
      const fromMemory = this.memory.get(path);
      if (fromMemory) return fromMemory;
      const hit = await cache?.match(url).catch(() => undefined);
      if (hit) return new Uint8Array(await hit.arrayBuffer());
      const bytes = await this.query('read', source);
      if (!(bytes instanceof Uint8Array)) throw new Error('Clang SDK header is unavailable.');
      this.files.set(path, bytes.byteLength);
      try {
        if (!cache) this.memory.set(path, bytes);
        else await cache.put(url, new Response(bytes, { headers: { 'Content-Length': String(bytes.byteLength) } }));
      } catch { this.memory.set(path, bytes); }
      return bytes;
    }

    const prefix = path + '/';
    if (operation === 'read_dir') {
      const names = await this.query('read_dir', source);
      if (names) return names.filter(name => sdkSourcePath(prefix + name)).map(name => prefix + name);
      return [...new Set([...this.files.keys()].filter(file => file.startsWith(prefix))
        .map(file => prefix + file.slice(prefix.length).split('/')[0]))];
    }

    let entry;
    if (this.files.has(path)) {
      let size = this.files.get(path);
      if (size === undefined) {
        const hit = await cache?.match(url).catch(() => undefined);
        if (hit) this.files.set(path, size = Number(hit.headers.get('Content-Length')));
      }
      if (size !== undefined) entry = { size, directory: false };
    }
    if (!entry && (path === SDK_ROOT || [...this.files.keys()].some(file => file.startsWith(prefix)))) {
      entry = { directory: true, size: 0 };
    }
    entry ??= await this.query('metadata', source);
    if (entry && directoryLookup && !entry.directory) entry = null;
    if (operation === 'canonicalize') {
      if (!entry) throw new Error('Clang SDK path does not exist.');
      return path;
    }
    if (!entry) return null;
    if (!this.inodes.has(path)) this.inodes.set(path, this.inodes.size + 1);
    return { inode: this.inodes.get(path), len: entry.size, is_dir: entry.directory, mtime_secs: 1, mtime_nanos: 0,
      is_symlink: false, is_fifo: false, is_executable: false, is_writable: false };
  }
}
