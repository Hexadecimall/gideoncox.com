import { LocalFolders } from '../assets/js/zed/local-folders.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { projectFiles } from '../assets/js/zed/browser-language-server.js';
import { FolderWatch } from '../assets/js/zed/folder-watch.js';
import { installNativeHost } from '../assets/js/zed/native-host.js';

const missing = () => new DOMException('Missing entry', 'NotFoundError');

function fixture() {
  const originals = new Map([['old.py', { revision: 10, text: 'print(1)' }]]);
  const root = {
    name: 'watch-fixture', kind: 'directory',
    async isSameEntry(other) { return this === other; },
    async *keys() { yield* originals.keys(); },
    async *values() { for (const name of originals.keys()) yield await this.getFileHandle(name); },
    async getDirectoryHandle() { throw missing(); },
    async getFileHandle(name) {
      if (!originals.has(name)) throw missing();
      return {
        kind: 'file', name,
        async getFile() {
          const record = originals.get(name);
          if (!record) throw missing();
          if (record.error) throw new DOMException('Unavailable', 'NotAllowedError');
          const file = new Blob([record.text]);
          file.lastModified = record.revision;
          return file;
        },
      };
    },
  };
  return { originals, root };
}

test('a language-server scan observes later disk additions without a project panel listing', async () => {
  const { originals, root } = fixture();
  const folders = new LocalFolders();
  const path = await folders.mount(root);
  originals.set('notes.txt', { revision: 1, text: '' });
  assert.deepEqual(await folders.listFiles(path, file => file.endsWith('.py'), 10), [path + '/old.py']);
  assert.deepEqual(await folders.drainChanges(), []);
  // Stopping midway through a later scan must preserve the complete baseline.
  await folders.listFiles(path, () => true, 1);
  originals.set('new.py', { revision: 1, text: 'import old' });
  originals.delete('old.py');
  assert.deepEqual((await folders.drainChanges()).sort(), [path + '/new.py', path + '/old.py']);
});

test('a picked device file reopens in its active worktree even when mounted twice', async () => {
  const folders = new LocalFolders();
  const inside = { kind: 'file', name: 'main.rs' };
  const outside = { kind: 'file', name: 'main.rs' };
  const root = { resolve: async file => file === inside ? ['nested', 'main.rs'] : null };
  const nested = { resolve: async file => file === inside ? ['main.rs'] : null };
  folders.mounts.set('/outer', root);
  folders.mounts.set('/inner', nested);
  assert.equal(await folders.pathForFile(inside, '/inner'), '/inner/main.rs');
  assert.equal(await folders.pathForFile(inside, '/outer'), '/outer/nested/main.rs');
  assert.equal(await folders.pathForFile(outside, '/inner'), undefined);
  nested.resolve = async () => { throw new DOMException('Folder access expired', 'NotAllowedError'); };
  assert.equal(await folders.pathForFile(inside, '/inner'), '/outer/nested/main.rs');
  await assert.rejects(folders.pathForFile(outside, '/inner'), { name: 'NotAllowedError' });
});

test('reselecting a device folder keeps its workspace identity across intervening folders and reloads', async t => {
  const records = new Map();
  let last;
  const history = {
    async rememberedFolder(root = last) { return records.get(root); },
    async rememberedFolders() { return [...records.values()]; },
    async rememberFolder(root, handle) { records.set(root, { root, handle }); last = root; },
  };
  function directory() {
    const { root } = fixture();
    root.name = 'same-name';
    root.queryPermission = async () => 'granted';
    return root;
  }
  const first = directory();
  const second = directory();
  let selection = first;
  const previous = globalThis.showDirectoryPicker;
  globalThis.showDirectoryPicker = async () => selection;
  t.after(() => {
    if (previous) globalThis.showDirectoryPicker = previous;
    else delete globalThis.showDirectoryPicker;
  });

  let folders = new LocalFolders(history);
  const a = await folders.pick();
  selection = second;
  const b = await folders.pick();
  assert.notEqual(a, b);
  folders.stopWatching();

  folders = new LocalFolders(history);
  assert.equal(await folders.restore(), b);
  assert.equal(folders.watches.size, 0);
  first.queryPermission = async () => 'prompt';
  assert.equal(await folders.restorePath(a, false), undefined);
  assert.equal(folders.rootFor(a), undefined);
  first.queryPermission = async () => 'granted';
  assert.equal(await folders.restorePath(a, false), a);
  assert.equal(folders.watches.has(a), false);
  assert.equal(await folders.restorePath(a + '/file', true), a);
  assert.equal(folders.watches.has(a), true);
  selection = first;
  assert.equal(await folders.pick(), a);
  assert.equal(records.size, 2);
  folders.stopWatching();
});

test('a missing device handle stays inside the folder provider', async t => {
  globalThis.window = { addEventListener() {} };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.zedHost;
    delete globalThis.zedLocalFolders;
  });
  const host = installNativeHost({});
  host.fs = () => assert.fail('Device path reached the host connector');
  host.processOpen = () => assert.fail('Device process reached the host connector');
  const path = '/browser-folders/' + crypto.randomUUID() + '/missing';
  assert.equal(await zedHost.fs('metadata', { path }), null);
  await assert.rejects(zedHost.fs('read', { path }), /grant access/);
  await assert.rejects(zedHost.fs('copy', { source: '/outside', target: path }), /browser-selected folders/);
  assert.throws(() => zedHost.processOpen({ cwd: path, command: 'unavailable' }), /browser projects/);
});

test('worktree scans accept directory suffixes and return canonical child paths', async t => {
  const { root } = fixture();
  const child = fixture().root;
  root.getDirectoryHandle = async name => {
    if (name === 'src') return child;
    throw missing();
  };
  const folders = new LocalFolders();
  t.after(() => folders.stopWatching());
  const path = await folders.mount(root);
  for (const dir of [path, path + '/src']) {
    assert.deepEqual(await folders.fs('read_dir', { path: dir + '/' }), [dir + '/old.py']);
    assert.equal(await folders.fs('canonicalize', { path: dir + '/' }), dir);
    assert.deepEqual(await folders.fs('metadata', { path: dir + '/' }), await folders.fs('metadata', { path: dir }));
  }
  assert.equal(await folders.fs('metadata', { path: path + '/old.py/' }), null);
  await assert.rejects(folders.fs('canonicalize', { path: path + '/old.py/' }), /does not exist/);
  await assert.rejects(folders.fs('read_dir', { path: path + '/../' }), /Invalid local folder path/);
});

test('folder polling feeds the native watch route for edits, moves, and removals', async t => {
  globalThis.window = { addEventListener() {} };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.zedHost;
    delete globalThis.zedLocalFolders;
  });
  const { originals, root } = fixture();
  const host = installNativeHost({});
  const path = await host.folders.mount(root);
  const fs = (op, args = {}) => globalThis.zedHost.fs(op, args);
  const oldFile = `${path}/old.py`;
  const renamed = `${path}/moved.py`;

  assert.deepEqual(await fs('read_dir', { path }), [oldFile]);
  await fs('read', { path: oldFile });
  assert.deepEqual((await fs('watch')).paths, []);

  originals.set('old.py', { revision: 11, text: 'print(2)' });
  assert.deepEqual((await fs('watch')).paths, [oldFile]);
  assert.deepEqual((await fs('watch')).paths, []);

  originals.set('old.py', { error: true });
  assert.deepEqual((await fs('watch')).paths, []);

  originals.delete('old.py');
  originals.set('moved.py', { revision: 12, text: 'print(2)' });
  assert.deepEqual(new Set((await fs('watch')).paths), new Set([oldFile, renamed]));
  assert.deepEqual(await fs('read_dir', { path }), [renamed]);
  assert.deepEqual((await fs('watch')).paths, []);
});

test('an open file keeps its polling priority during a language-server scan', async t => {
  const { originals, root } = fixture();
  const folders = new LocalFolders();
  globalThis.zedLocalFolders = folders;
  t.after(() => { folders.stopWatching(); delete globalThis.zedLocalFolders; });
  const path = await folders.mount(root);
  for (let i = 0; i < 80; i++) {
    const name = `source${i}.rs`;
    originals.set(name, { revision: 1, text: 'fn marker() {}' });
    await folders.fs('metadata', { path: `${path}/${name}` });
  }
  const openFile = `${path}/old.py`;
  await folders.fs('read', { path: openFile });
  const files = await projectFiles({}, path, name => name.endsWith('.rs'));
  assert.equal(files.length, 80);

  originals.set('old.py', { revision: 11, text: 'print(2)' });
  assert.deepEqual(await folders.drainChanges(), [openFile]);
  assert.deepEqual(await folders.drainChanges(), []);
});

test('the browser observer reports exact paths and falls back after dropped events', async t => {
  let callback;
  let disconnected = false;
  const handle = {};
  globalThis.FileSystemObserver = class {
    constructor(listener) { callback = listener; }
    async observe(target, options) {
      assert.equal(target, handle);
      assert.deepEqual(options, { recursive: true });
    }
    disconnect() { disconnected = true; }
  };
  t.after(() => { delete globalThis.FileSystemObserver; });
  const root = '/browser-folders/fixture';
  const changed = [];
  let checks = 0;
  const watch = new FolderWatch(root, async () => {
    checks++;
    return { type: 'file', revision: 'new' };
  }, path => changed.push(path));
  watch.remember(`${root}/old.py`, 'file', 'old', true);
  await watch.start(handle);
  await watch.poll();
  assert.equal(checks, 0);
  callback([
    { type: 'moved', relativePathComponents: ['src', 'new.py'], relativePathMovedFrom: ['old.py'] },
    { type: 'modified', relativePathComponents: ['..', 'private'] },
  ]);
  assert.deepEqual(changed, [`${root}/src/new.py`, `${root}/old.py`]);
  callback([{ type: 'unknown', relativePathComponents: [] }]);
  assert.equal(disconnected, true);
  await watch.poll();
  assert.equal(checks, 1);
  assert.deepEqual(changed, [`${root}/src/new.py`, `${root}/old.py`, `${root}/old.py`]);
});

test('fallback batches stay bounded while recently read files get checked first', async () => {
  const checked = [];
  const watch = new FolderWatch('/fixture', async path => {
    checked.push(path);
    return { type: 'file', revision: 'same' };
  }, () => assert.fail('Unexpected change'));
  for (let index = 0; index < 60; index++) watch.remember(`/fixture/${index}`, 'file', 'same');
  watch.remember('/fixture/recent', 'file', 'same', true);
  await watch.poll();
  assert.equal(checked[0], '/fixture/recent');
  assert.equal(checked.length, 25);
  await watch.poll();
  await watch.poll();
  assert.equal(new Set(checked).size, 61);
});

test('device-folder removal respects type, recursion, missing entries and the mount boundary', async () => {
  const { root } = fixture();
  const folders = new LocalFolders();
  const project = await folders.mount(root);
  folders.stopWatching();
  const entries = new Map([['note', 'file'], ['src', 'directory']]);
  const removals = [];
  function get(name, kind) {
    if (!entries.has(name)) throw missing();
    if (entries.get(name) !== kind) throw new DOMException('Wrong type', 'TypeMismatchError');
    return { kind };
  }
  root.getFileHandle = async name => get(name, 'file');
  root.getDirectoryHandle = async name => get(name, 'directory');
  root.removeEntry = async (name, options) => {
    if (name === 'src' && !options.recursive) throw new DOMException('Not empty', 'InvalidModificationError');
    removals.push([name, options.recursive]);
    entries.delete(name);
  };
  const remove = (op, path, options = {}) => folders.fs(op, { path, ...options });
  await assert.rejects(remove('remove_dir', project, { recursive: true }), /project root cannot be deleted/);
  await assert.rejects(remove('remove_file', project + '/../note'), /Invalid/);
  await assert.rejects(remove('remove_file', project + '/src', { recursive: true }), { name: 'TypeMismatchError' });
  await assert.rejects(remove('remove_dir', project + '/note'), { name: 'TypeMismatchError' });
  await assert.rejects(remove('remove_dir', project + '/src'), { name: 'InvalidModificationError' });
  await remove('remove_file', project + '/note', { recursive: true });
  await remove('remove_file', project + '/note', { ignore_if_not_exists: true });
  await assert.rejects(remove('remove_file', project + '/note'), { name: 'NotFoundError' });
  await remove('remove_dir', project + '/src', { recursive: true });
  assert.deepEqual(removals, [['note', false], ['src', true]]);
  assert.deepEqual(new Set(await folders.drainChanges()), new Set([project + '/note', project + '/src']));
});

test('duplicating a device file passes the file directly to the destination writer', async () => {
  const { root } = fixture();
  const folders = new LocalFolders();
  const project = await folders.mount(root);
  folders.stopWatching();
  const sourceFile = { size: 64 * 1024 * 1024, arrayBuffer: () => assert.fail('Buffered the source') };
  const writes = [];
  let copied = false;
  root.getFileHandle = async (name, options) => {
    if (name === 'source') return { kind: 'file', getFile: async () => sourceFile };
    if (name !== 'duplicate' || (!copied && !options?.create)) throw missing();
    return { kind: 'file', createWritable: async () => ({
      write: async file => writes.push(file), close: async () => { copied = true; },
    }) };
  };
  const args = { source: project + '/source', target: project + '/duplicate' };
  await folders.fs('copy', args);
  await assert.rejects(folders.fs('copy', args), /already exists/);
  await folders.fs('copy', { ...args, ignore_if_exists: true });
  assert.deepEqual(writes, [sourceFile]);
  await folders.fs('copy', { ...args, overwrite: true });
  assert.deepEqual(writes, [sourceFile, sourceFile]);
});

test('device-file moves preserve the source on conflicts and report both paths after success', async () => {
  const { root } = fixture();
  const folders = new LocalFolders();
  const project = await folders.mount(root);
  folders.stopWatching();
  const moves = [];
  const source = {
    name: 'source', kind: 'file',
    async isSameEntry(handle) { return handle === this; },
    async move(directory, name) { moves.push([directory, name]); },
  };
  const other = { kind: 'file' };
  root.getFileHandle = async name => {
    if (name === 'source' || name === 'SOURCE') return source;
    if (name === 'other') return other;
    throw missing();
  };
  const path = name => project + '/' + name;
  const move = (from, to, options) => folders.fs('rename', { source: path(from), target: path(to), ...options });
  await assert.rejects(move('source', 'other'), /already exists/);
  await move('source', 'other', { ignore_if_exists: true });
  await assert.rejects(move('missing', 'other'), /does not exist/);
  await assert.rejects(move('other', 'unused'), /cannot move/);
  assert.deepEqual(moves, []);
  folders.inodes.set(path('source'), 57);
  await move('source', 'SOURCE');
  assert.deepEqual(moves, [[root, 'SOURCE']]);
  assert.equal(folders.inodes.get(path('SOURCE')), 57);
  assert.equal(folders.inodes.has(path('source')), false);
  assert.deepEqual(new Set(await folders.drainChanges()), new Set([path('source'), path('SOURCE')]));
  await move('source', 'other', { overwrite: true });
  assert.deepEqual(moves[1], [root, 'other']);
});
