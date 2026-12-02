import * as folderHistory from './folder-history.js?v=device-history-1';
import { FolderWatch, directoryRevision, fileRevision } from './folder-watch.js?v=1';

const PREFIX = '/browser-folders';
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_GIT_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const MAX_GIT_ENTRIES = 8192;
const UNUSED_GIT_DIRECTORIES = new Set(['hooks', 'logs', 'lfs', 'modules', 'worktrees']);
const GIT_REFRESH_FILES = new Set(['.git/HEAD', '.git/index', '.git/packed-refs', '.git/config']);
// Loose objects and pack data are immutable. Pass the disk-backed File to the
// worker so inspecting HEAD does not read the project's entire history.
const DISK_GIT_OBJECT = /^\.git\/objects\/(?:[a-f0-9]{2}\/[a-f0-9]{38}|pack\/pack-[a-f0-9]{40}\.(?:pack|idx))$/;
const WORKTREE_GIT_FILES = new Set(['.gitignore', '.gitattributes', '.gitmodules']);
const ACCESS = { mode: 'readwrite' };

// A tracked descendant still participates in status when its parent is ignored.
// Preserve the disk spelling when the selected filesystem folds case.
function trackedDirectoryChildren(paths) {
  const children = new Map();
  for (const path of paths) {
    let parent = '';
    for (const name of path.toLowerCase().split('/')) {
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent).add(name);
      parent = parent ? parent + '/' + name : name;
    }
  }
  return children;
}

function safePart(part) {
  return typeof part === 'string' && part.length > 0 && part !== '.' && part !== '..' && !/[\\/\x00]/.test(part);
}

export function isDevicePath(path) {
  return typeof path === 'string' && (path === PREFIX || path.startsWith(PREFIX + '/'));
}

function mountRoot(path) {
  if (!isDevicePath(path)) return;
  const [, , id, name] = path.split('/');
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) && safePart(name)) return `${PREFIX}/${id}/${name}`;
}

function validRecord(record) {
  return record?.handle?.kind === 'directory' && safePart(record.handle.name)
    && mountRoot(record.root) === record.root && record.root?.endsWith('/' + record.handle.name);
}

async function hasFolderAccess(handle) {
  try { return await handle.queryPermission(ACCESS) === 'granted'; }
  catch { return false; }
}

async function entryAt(directory, name) {
  try { return await directory.getFileHandle(name); }
  catch (error) {
    if (error.name !== 'TypeMismatchError' && error.name !== 'NotFoundError') throw error;
  }
  try { return await directory.getDirectoryHandle(name); }
  catch (error) {
    if (error.name !== 'NotFoundError') throw error;
    return null;
  }
}

async function replaceFile(handle, contents) {
  const writer = await handle.createWritable();
  try {
    await writer.write(contents);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}

/** Local directory handles selected in Chromium's picker. */
export class LocalFolders {
  mounts = new Map();
  changed = new Set();
  inodes = new Map();
  nextInode = 1;
  watches = new Map();

  constructor(history = folderHistory) {
    this.history = history;
  }

  available() { return typeof globalThis.showDirectoryPicker === 'function'; }
  async pick() {
    const folder = await globalThis.showDirectoryPicker({ ...ACCESS, id: 'zed-project-folder' });
    const select = async () => {
      const history = await this.history.rememberedFolders().catch(() => undefined) ?? [];
      let root;
      for (const record of history) {
        if (validRecord(record) && record.handle.name === folder.name
            && await folder.isSameEntry(record.handle).catch(() => false)) {
          root = record.root;
          break;
        }
      }
      root = await this.mount(folder, root);
      await this.history.rememberFolder(root, folder).catch(() => {});
      return root;
    };
    // Two tabs choosing a new directory must agree on its workspace identity.
    try {
      if (globalThis.navigator?.locks) return await navigator.locks.request('zed-device-folder-selection', select);
    } catch (error) {
      if (error.name !== 'SecurityError') throw error;
    }
    return select();
  }

  async pathForFile(file, preferredRoot) {
    if (file.kind !== 'file') return;
    // A nested folder may also be mounted on its own. Prefer the active
    // worktree so opening the file reuses its existing tab and settings.
    const roots = new Set([preferredRoot, ...this.mounts.keys()]);
    let unavailable;
    for (const root of roots) {
      const directory = this.mounts.get(root);
      if (!directory?.resolve) continue;
      try {
        const parts = await directory.resolve(file);
        if (parts?.length && parts.every(safePart)) return [root, ...parts].join('/');
      } catch (error) {
        unavailable ??= error;
      }
    }
    // Import only if every available mount ruled the file out.
    if (unavailable) throw unavailable;
  }

  async lastSelected() {
    if (!this.available()) return;
    const record = await this.history.rememberedFolder().catch(() => undefined);
    if (validRecord(record)) return record;
  }

  async restore() {
    const record = await this.lastSelected();
    if (record && await hasFolderAccess(record.handle)) {
      // The startup setting may choose another project or an empty window.
      // Keep legacy last-only handles available without watching an unused directory.
      this.mounts.set(record.root, record.handle);
      return record.root;
    }
  }

  async reauthorize(record) {
    // This must be the first awaited action in the click handler so the browser sees user activation.
    if (await record.handle.requestPermission(ACCESS) !== 'granted') throw new Error('Folder access was not granted.');
    return this.mount(record.handle, record.root);
  }

  async mount(folder, root) {
    if (folder.kind !== 'directory' || !safePart(folder.name)) throw new Error('Choose a folder.');
    if (!root || !this.mounts.has(root)) {
      for (const [path, handle] of this.mounts) {
        if (await folder.isSameEntry(handle).catch(() => false)) {
          root = path;
          break;
        }
      }
    }
    const path = root ?? `${PREFIX}/${crypto.randomUUID()}/${folder.name}`;
    this.mounts.set(path, folder);
    this.watch(path);
    return path;
  }

  watch(root) {
    if (this.watches.has(root)) return;
    const watch = new FolderWatch(root, candidate => this.readRevision(candidate), changed => this.changed.add(changed));
    this.watches.set(root, watch);
    void watch.start(this.mounts.get(root));
  }

  // Open Recent checks metadata for old projects before the user selects one.
  // Leave those directories unwatched until Zed starts reading their contents.
  async restorePath(path, watch) {
    const root = mountRoot(path);
    if (!root) return;
    if (!this.mounts.has(root)) {
      const record = await this.history.rememberedFolder(root).catch(() => undefined);
      if (!validRecord(record) || record.root !== root
          || !await hasFolderAccess(record.handle)) return;
      this.mounts.set(root, record.handle);
    }
    if (watch) this.watch(root);
    return root;
  }

  rootFor(path) {
    const root = mountRoot(path);
    if (this.mounts.has(root)) return root;
  }

  parsed(path) {
    const root = this.rootFor(path);
    if (!root) throw new Error('Choose a local folder before opening its files.');
    const parts = path === root ? [] : path.slice(root.length + 1).split('/');
    if (!parts.every(safePart)) throw new Error('Invalid local folder path.');
    return { parts, directory: this.mounts.get(root) };
  }

  async directory({ directory, parts }, create = false) {
    for (const name of parts) directory = await directory.getDirectoryHandle(name, { create });
    return directory;
  }

  async entry(path) {
    const location = this.parsed(path);
    if (!location.parts.length) return location.directory;
    const name = location.parts.pop();
    try { return await entryAt(await this.directory(location), name); }
    catch (error) {
      if (error.name !== 'NotFoundError' && error.name !== 'TypeMismatchError') throw error;
      return null;
    }
  }

  async openFile(path, handle, recent = false) {
    handle ??= await this.entry(path);
    if (handle?.kind !== 'file') throw new Error('File does not exist.');
    const file = await handle.getFile();
    this.rememberFile(path, file, recent);
    return file;
  }

  async read(path, recent = false) {
    const file = await this.openFile(path, undefined, recent);
    if (file.size > MAX_FILE_BYTES) throw new Error('This file exceeds the 32 MB browser limit.');
    return new Uint8Array(await file.arrayBuffer());
  }

  async write(path, bytes, options) {
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error('This file exceeds the 32 MB browser limit.');
    return this.writeContents(path, bytes, options);
  }

  async writeContents(path, contents, { allowExisting = true, ignoreExisting = false } = {}) {
    const location = this.parsed(path);
    const name = location.parts.pop();
    if (!name) throw new Error('Choose a file inside the folder.');
    const directory = await this.directory(location);
    const existing = await entryAt(directory, name);
    if (existing && ignoreExisting) return;
    if (existing && !allowExisting) throw new Error('File already exists.');
    const handle = await directory.getFileHandle(name, { create: true });
    await replaceFile(handle, contents);
    this.changed.add(path);
  }

  async rename({ source, target, create_parents: createParents, overwrite, ignore_if_exists: ignoreExisting }) {
    if (source === this.rootFor(source)) throw new Error('A project root cannot be renamed.');
    const destination = this.parsed(target);
    const name = destination.parts.pop();
    if (!name) throw new Error('Choose a destination inside the project folder.');
    const entry = await this.entry(source);
    if (!entry) throw new Error('Source does not exist.');
    if (source === target) return;
    if (entry.kind !== 'file' || typeof entry.move !== 'function') {
      throw new Error('This browser cannot move this entry directly on disk.');
    }

    const directory = await this.directory(destination, Boolean(createParents));
    const existing = await entryAt(directory, name);
    // A change of letter case can resolve to the same file on disk.
    if (existing && !await entry.isSameEntry(existing)) {
      if (ignoreExisting) return;
      if (!overwrite || existing.kind !== 'file') throw new Error('Destination already exists.');
    }
    await entry.move(directory, name);
    const inode = this.inodes.get(source);
    this.inodes.delete(source);
    this.inodes.delete(target);
    if (inode !== undefined) this.inodes.set(target, inode);
    this.changed.add(source);
    this.changed.add(target);
  }

  async remove(path, kind, { recursive, ignore_if_not_exists: ignoreMissing }) {
    const location = this.parsed(path);
    const name = location.parts.pop();
    if (!name) throw new Error('A project root cannot be deleted.');

    try {
      const parent = await this.directory(location);
      // Resolve the expected entry type before any recursive operation.
      const entry = kind === 'directory'
        ? await parent.getDirectoryHandle(name)
        : await parent.getFileHandle(name);
      const options = { recursive: kind === 'directory' && Boolean(recursive) };
      try {
        if (typeof entry.remove === 'function') await entry.remove(options);
        else await parent.removeEntry(name, options);
      } finally {
        // A failed recursive removal may still have removed some children.
        this.changed.add(path);
      }
    } catch (error) {
      if (!ignoreMissing || error.name !== 'NotFoundError') throw error;
    }

    for (const known of this.inodes.keys()) {
      if (known === path || (kind === 'directory' && known.startsWith(path + '/'))) {
        this.inodes.delete(known);
        this.changed.add(known);
      }
    }
  }

  async drainChanges() {
    await Promise.all([...this.watches.values()].map(watch => watch.poll()));
    const paths = [...this.changed];
    this.changed.clear();
    return paths;
  }

  stopWatching() {
    for (const watch of this.watches.values()) watch.stop();
  }

  rememberFile(path, file, recent = false) {
    this.watches.get(this.rootFor(path))?.remember(path, 'file', fileRevision(file), recent);
  }

  async directoryNames(directory) {
    const names = [];
    for await (const name of directory.keys()) if (safePart(name)) names.push(name);
    return names;
  }

  async readRevision(path) {
    const entry = await this.entry(path);
    if (!entry) return undefined;
    if (entry.kind === 'directory') {
      const names = await this.directoryNames(entry);
      return { type: 'directory', revision: directoryRevision(names) };
    }
    return { type: 'file', revision: fileRevision(await entry.getFile()) };
  }

  async listFiles(path, include, limit) {
    const paths = [];
    for await (const entry of this.fileHandles(path, include, limit)) paths.push(entry.path);
    return paths;
  }

  async *fileHandles(path, include, limit, running = () => true) {
    const directory = await this.directory(this.parsed(path));
    const queue = [[path, directory]];
    let count = 0;
    const skip = new Set(['.git', '.config', '.venv', '__pycache__', 'target', 'node_modules']);
    for (let index = 0; index < queue.length && index < limit; index++) {
      const [parent, handle] = queue[index];
      const names = [];
      for await (const entry of handle.values()) {
        if (!running()) return;
        if (!safePart(entry.name)) continue;
        names.push(entry.name);
        if (skip.has(entry.name)) continue;
        const name = `${parent}/${entry.name}`;
        if (entry.kind === 'directory') {
          if (queue.length < limit) queue.push([name, entry]);
        } else if (include(name)) {
          yield { path: name, handle: entry };
          if (++count === limit) return;
        }
      }
      // Only a complete listing can be compared with a later disk poll.
      this.watches.get(this.rootFor(parent))?.remember(parent, 'directory', directoryRevision(names));
    }
  }

  async gitSnapshot(path, includeTree, { selectContents, selectFiles, ignoredDirectories, configOnly = false } = {}) {
    const root = await this.directory(this.parsed(path));
    const metadata = await entryAt(root, '.git');
    if (metadata?.kind !== 'directory') {
      throw new Error('The selected folder needs a Git directory. Linked worktrees are unavailable.');
    }

    const directories = [['.git', metadata]];
    const snapshot = [['.git', null]];
    const diskConfig = new TextEncoder().encode('\n[core]\n\tfilemode = false\n');
    let followsIncludes = false;
    let bytes = 0;
    let trackedPaths;
    let indexedChildren;
    const ignored = new Set();
    const ruleFiles = [];
    let nextLevel = [];

    for (let index = 0; index < directories.length; index++) {
      const [parent, directory] = directories[index];
      if (parent === '' && selectFiles) {
        const names = selectFiles(snapshot);
        if (names) {
          for (const name of names) {
            const entry = await this.entry(`${path}/${name}`);
            if (entry?.kind !== 'file') continue;
            const file = await entry.getFile();
            if (snapshot.length >= MAX_GIT_ENTRIES) {
              throw new Error('The repository exceeds the browser Git snapshot limit.');
            }
            snapshot.push([name, file]);
          }
          continue;
        }
      }
      if (parent === '' && selectContents) {
        trackedPaths = await selectContents(snapshot);
        if (trackedPaths && ignoredDirectories) {
          indexedChildren = trackedDirectoryChildren(trackedPaths);
          for (const entry of snapshot) {
            if (['.git/HEAD', '.git/config', '.git/info/exclude', '.git/objects', '.git/refs'].includes(entry[0])) {
              ruleFiles.push(entry);
            }
          }
        }
      }
      if (configOnly && parent === '.git/objects' && !followsIncludes) continue;
      const worktree = parent !== '.git' && !parent.startsWith('.git/');
      const watchGitDirectory = parent === '.git' || parent === '.git/refs' || parent.startsWith('.git/refs/');
      const gitNames = [];
      const parentIgnored = ignored.has(parent);
      const trackedHere = indexedChildren?.get(parent.toLowerCase());
      for await (const entry of directory.values()) {
        if (watchGitDirectory && safePart(entry.name)) gitNames.push(entry.name);
        if (!safePart(entry.name) || entry.name === '.git' ||
            (parent === '.git' && UNUSED_GIT_DIRECTORIES.has(entry.name))) continue;
        const trackedChild = trackedHere?.has(entry.name.toLowerCase());
        if (parentIgnored && !trackedChild && !WORKTREE_GIT_FILES.has(entry.name)) continue;
        if (snapshot.length >= MAX_GIT_ENTRIES) throw new Error('The repository exceeds the browser Git snapshot limit.');
        const name = parent ? `${parent}/${entry.name}` : entry.name;
        if (entry.kind === 'directory') {
          if (worktree && indexedChildren) {
            if (parentIgnored) ignored.add(name);
            nextLevel.push([name, entry]);
          } else directories.push([name, entry]);
          snapshot.push([name, null]);
          continue;
        }

        if (worktree && trackedPaths && !trackedPaths.has(name) && !trackedChild && !WORKTREE_GIT_FILES.has(entry.name)) {
          // Status needs the filename to report untracked files and apply ignore rules.
          snapshot.push([name, new Uint8Array()]);
          continue;
        }
        const file = await entry.getFile();
        if (GIT_REFRESH_FILES.has(name) || name.startsWith('.git/refs/')) {
          this.rememberFile(`${path}/${name}`, file, GIT_REFRESH_FILES.has(name));
        }
        if (name === '.git/objects/info/alternates' && file.size) {
          throw new Error('Git object stores outside the selected repository are unavailable.');
        }
        if (worktree || DISK_GIT_OBJECT.test(name)) {
          snapshot.push([name, file]);
          if (indexedChildren && entry.name === '.gitignore') ruleFiles.push([name, file]);
          continue;
        }
        const config = name === '.git/config';
        bytes += file.size + (config ? diskConfig.length : 0);
        if (bytes > MAX_GIT_SNAPSHOT_BYTES) throw new Error('The repository exceeds the browser Git snapshot limit.');
        const contents = new Uint8Array(await file.arrayBuffer());
        if (configOnly && (config || name === '.git/config.worktree')) {
          followsIncludes ||= /\binclude(?:if)?\b/i.test(new TextDecoder().decode(contents));
        }
        if (!config) {
          snapshot.push([name, contents]);
          continue;
        }
        // Directory handles expose file contents without executable bits.
        // Override filemode only inside the worker's temporary repository.
        const isolatedConfig = new Uint8Array(contents.length + diskConfig.length);
        isolatedConfig.set(contents);
        isolatedConfig.set(diskConfig, contents.length);
        snapshot.push([name, isolatedConfig]);
      }
      // Ask libgit2 about a whole level after collecting every parent's .gitignore.
      if (worktree && index + 1 === directories.length && nextLevel.length) {
        const candidates = nextLevel.map(([name]) => name).filter(name => !ignored.has(name));
        const hasRules = ruleFiles.some(([name]) => name === '.git/info/exclude' || name.split('/').pop() === '.gitignore');
        if (hasRules && candidates.length) {
          for (const name of await ignoredDirectories(ruleFiles, candidates)) ignored.add(name);
        }
        for (const item of nextLevel) {
          if (!ignored.has(item[0]) || indexedChildren.has(item[0].toLowerCase())) directories.push(item);
        }
        nextLevel = [];
      }
      // Content selection can inspect refs and objects as well as the index.
      if (includeTree && !worktree && index + 1 === directories.length) directories.push(['', root]);
      if (watchGitDirectory) {
        this.watches.get(this.rootFor(path))?.remember(`${path}/${parent}`, 'directory', directoryRevision(gitNames));
      }
    }
    return snapshot;
  }

  async fs(operation, args) {
    // Joining the worktree root to an empty relative path produces a trailing slash.
    const directoryLookup = args.path?.endsWith('/') &&
      ['metadata', 'canonicalize', 'read_dir'].includes(operation);
    const path = directoryLookup ? args.path.replace(/\/+$/, '') : args.path;
    switch (operation) {
      case 'metadata': {
        const entry = await this.entry(path);
        if (!entry || (directoryLookup && entry.kind !== 'directory')) return null;
        if (!this.inodes.has(path)) this.inodes.set(path, this.nextInode++);
        const isDirectory = entry.kind === 'directory';
        const file = isDirectory ? null : await entry.getFile();
        if (file) this.rememberFile(path, file);
        const modified = file?.lastModified ?? 0;
        return {
          inode: this.inodes.get(path), mtime_secs: Math.floor(modified / 1000),
          mtime_nanos: (modified % 1000) * 1_000_000, len: file?.size ?? 0,
          is_symlink: false, is_dir: isDirectory, is_fifo: false, is_executable: false,
          is_writable: true,
        };
      }
      case 'read_dir': {
        const directory = await this.directory(this.parsed(path));
        const names = await this.directoryNames(directory);
        this.watches.get(this.rootFor(path))?.remember(path, 'directory', directoryRevision(names));
        return names.map(name => `${path}/${name}`);
      }
      // Language servers and builds scan files in bulk. Reserve frequent polling for editor reads.
      case 'read': return this.read(path, true);
      case 'write': return this.write(path, args.data);
      case 'create_file': return this.write(path, new Uint8Array(), {
        allowExisting: Boolean(args.overwrite), ignoreExisting: Boolean(args.ignore_if_exists),
      });
      case 'create_dir': {
        await this.directory(this.parsed(path), true);
        this.changed.add(path);
        return;
      }
      case 'canonicalize': {
        const entry = await this.entry(path);
        if (!entry || (directoryLookup && entry.kind !== 'directory')) throw new Error('Path does not exist.');
        return path;
      }
      case 'copy': {
        const source = await this.entry(args.source);
        if (source?.kind !== 'file') throw new Error('Choose a file to copy.');
        // The browser can copy a disk-backed File without materializing its bytes in the editor.
        return this.writeContents(args.target, await source.getFile(), {
          allowExisting: Boolean(args.overwrite), ignoreExisting: Boolean(args.ignore_if_exists),
        });
      }
      case 'rename': return this.rename(args);
      case 'remove_file': return this.remove(path, 'file', args);
      case 'remove_dir': return this.remove(path, 'directory', args);
      default: throw new Error('This file operation is unavailable for browser-selected folders.');
    }
  }
}
