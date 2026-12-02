const MAX_PENDING = 8;
const TIMEOUT = 30_000;
const decoder = new TextDecoder();
const pathDecoder = new TextDecoder('utf-8', { fatal: true });
const READ_OPERATIONS = new Set([
  'head', 'status', 'branches', 'show', 'read-index', 'read-head', 'read-tree', 'read-blob',
  'resolve', 'diff', 'diff-stat', 'tree-diff', 'diff-merge-base', 'blame-revision', 'blame-buffer', 'history',
  'search-commits', 'read-commit', 'commit-files',
  'remotes', 'branch-remote', 'default-branch', 'stash-list', 'remotes-containing-head',
]);

function canSelectWorktreeContents(operations) {
  return operations.length > 0 && operations.every(([operation, range]) =>
    operation === 'status' || operation === 'diff-merge-base' || (operation === 'tree-diff' && range === 'worktree')
    || (operation === 'diff' || operation === 'diff-stat') && (range === 'index-worktree' || range === 'head-worktree'));
}

// Blame uses committed blobs or the editor's supplied buffer. Only author
// mappings and attributes for that path need to come from the working tree.
function blameFiles(snapshot, operations) {
  for (const [name, bytes] of snapshot) {
    if ((name === '.git/config' || name === '.git/config.worktree') && bytes
      && /include|mailmap|attributesfile|worktreeconfig/i.test(decoder.decode(bytes))) return;
  }
  const files = new Set(['.mailmap', '.gitattributes']);
  for (const [, path] of operations) {
    const parts = path.split('/');
    if (parts.some(part => !part || part === '..' || part === '.' || part === '.git' || /[\\\0]/.test(part))) {
      throw new Error('Invalid Git blame path.');
    }
    parts.pop();
    let parent = '';
    for (const part of parts) {
      parent += part + '/';
      files.add(parent + '.gitattributes');
    }
  }
  return files;
}

export class BrowserGit {
  constructor(makeWorker = () => new Worker('/editor/runtime/git/worker.js?v=git-index-batch-1', { type: 'module' })) {
    this.makeWorker = makeWorker;
    this.pending = new Map();
    this.nextId = 0;
    this.folderSnapshots = 0;
  }

  start() {
    const worker = this.makeWorker();
    worker.addEventListener('message', ({ data }) => {
      const request = this.pending.get(data.id);
      if (!request) return;
      this.pending.delete(data.id);
      clearTimeout(request.timer);
      if (data.error) request.reject(new Error(data.error));
      else request.resolve(data);
    });
    worker.addEventListener('error', event => {
      event.preventDefault();
      this.stop(new Error(event.message || 'The browser Git worker stopped.'));
    });
    worker.addEventListener('messageerror', () => this.stop(new Error('Could not read the browser Git worker response.')));
    return worker;
  }

  stop(error) {
    this.worker?.terminate();
    this.worker = undefined;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }

  async trackedPaths(snapshot, operations) {
    const config = snapshot.find(([name]) => name === '.git/config')?.[1];
    // Custom ignore rules, worktree configuration, and included config files can
    // refer to arbitrary paths that need their real contents in the snapshot.
    if (config && /excludesfile|attributesfile|include|worktree|objectformat/i.test(decoder.decode(config))) return undefined;
    const index = snapshot.find(([name]) => name === '.git/index')?.[1];
    const queries = operations.filter(([op, range]) => op === 'tree-diff' && range === 'worktree')
      .map(([, , base, head]) => ['tree-diff', 'index-deletions', base, head]);
    // A file absent from the index may have been recreated since the common
    // ancestor. Read those candidates in addition to the currently tracked files.
    if (!queries.length && !index) return new Set();
    const metadata = queries.length ? structuredClone(snapshot) : [['.git/index', index.slice()]];
    if (index) queries.unshift(['index-paths']);
    const { results } = await this.send(metadata, queries, null);
    const paths = new Set();
    for (const bytes of results) {
      if (bytes === null) return undefined;
      try {
        for (const path of pathDecoder.decode(bytes).split('\0')) if (path) paths.add(path);
      } catch { return undefined; }
    }
    return paths;
  }

  async ignoredDirectories(entries, names) {
    const query = ['ignored-directories', ...names.map(name => name + '/')];
    // send transfers byte buffers. Keep the original metadata for the final status request.
    const { results } = await this.send(structuredClone(entries), [query], null);
    return new Set(pathDecoder.decode(results[0]).split('\0').filter(Boolean).map(path => path.slice(0, -1)));
  }

  async requestSelectedFolder(root, includeTree, operations, input) {
    if (operations.some(([operation]) => !READ_OPERATIONS.has(operation))) {
      throw new Error('Git changes to folders opened from disk are unavailable.');
    }
    if (this.pending.size + this.folderSnapshots >= MAX_PENDING) {
      throw new Error('Too many browser Git requests are running.');
    }
    const folders = globalThis.zedLocalFolders;
    if (!folders) throw new Error('Open a local folder before reading its Git history.');
    this.folderSnapshots++;
    let entries;
    try {
      const selectContents = includeTree && canSelectWorktreeContents(operations)
        ? snapshot => this.trackedPaths(snapshot, operations) : undefined;
      const configOnly = !includeTree && operations.every(([operation]) =>
        operation === 'remotes' || operation === 'branch-remote' || operation === 'default-branch');
      const selectFiles = includeTree && operations.every(([op]) => op === 'blame-buffer' || op === 'blame-revision')
        ? snapshot => blameFiles(snapshot, operations) : undefined;
      entries = await folders.gitSnapshot(root, includeTree, {
        selectContents, selectFiles, configOnly,
        ignoredDirectories: (entries, names) => this.ignoredDirectories(entries, names),
      });
    } finally {
      this.folderSnapshots--;
    }
    return this.request(entries, operations, input);
  }

  request(entries, operations, input = null) {
    if (this.pending.size + this.folderSnapshots >= MAX_PENDING) return Promise.reject(new Error('Too many browser Git requests are running.'));
    return this.send(entries, operations, input);
  }

  send(entries, operations, input) {
    this.worker ??= this.start();
    const id = ++this.nextId;
    const buffers = new Set();
    if (input) buffers.add(input.buffer);
    for (const [, bytes] of entries) {
      if (bytes instanceof Uint8Array) buffers.add(bytes.buffer);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop(new Error('The browser Git worker did not respond.')), TIMEOUT);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.worker.postMessage({ id, entries, operations, input }, [...buffers]);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }
}
