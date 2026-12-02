import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { allocateSharedMemory } from '../editor/runtime/shared-memory.js';
import { MAX_PROJECT, projectFiles, readLanguageFile } from '../assets/js/zed/browser-language-server.js';
import { LocalFolders } from '../assets/js/zed/local-folders.js';
import { ClangHeaders } from '../assets/js/zed/clang-headers.js';
import { SDK_ROOT } from '../editor/runtime/clangd/sdk-paths.js';
import { BrowserClangd } from '../assets/js/zed/browser-clangd.js';
import { LspFrames, lspFrame } from '../assets/js/zed/lsp-stream.js';
import { installNativeHost } from '../assets/js/zed/native-host.js';
import { ProjectFlagFiles, projectBuildFlags } from '../editor/runtime/clangd/build-flags.js';

const compileTestModule = () => WebAssembly.compile(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));

test('clangd headers reopen read-only from browser storage without starting a language server', async () => {
  const entries = new Map();
  const cache = {
    keys: async () => [...entries.keys()].map(key => new URL(key, 'https://editor.example')).map(url => ({ url: url.href })),
    match: async key => entries.get(key)?.clone(), put: async (key, value) => entries.set(key, value),
  };
  const caches = { open: async () => cache };
  const bytes = new TextEncoder().encode('int puts(const char *);');
  const header = SDK_ROOT + '/usr/include/wasm32-wasi/stdio.h';
  const files = new ClangHeaders(async (operation, path) => {
    assert.equal(path, '/usr/include/wasm32-wasi/stdio.h');
    assert.equal(operation, 'read');
    return bytes;
  }, caches);
  assert.deepEqual(await files.fs('read', { path: header }), bytes);
  const restored = new ClangHeaders(async () => null, caches);
  const metadata = await restored.fs('metadata', { path: header });
  assert.equal(metadata.is_writable, false);
  assert.equal(metadata.len, bytes.length);
  assert.equal(await restored.fs('metadata', { path: header + '/' }), null);
  assert.deepEqual(await restored.fs('read', { path: header }), bytes);
  assert.deepEqual(await restored.fs('read_dir', { path: SDK_ROOT + '/usr/include' }), [SDK_ROOT + '/usr/include/wasm32-wasi']);
  assert.equal(await restored.fs('metadata', { path: SDK_ROOT + '/usr/include/../../secret' }), null);
  for (const operation of ['write', 'remove_file', 'rename', 'create_dir']) {
    await assert.rejects(restored.fs(operation, { path: header }), /read-only/);
  }
});

test('restoring header tabs never waits for a worker that needs the workspace to start', { timeout: 1500 }, async t => {
  const runtime = Promise.withResolvers();
  globalThis.crossOriginIsolated = true;
  const clangd = new BrowserClangd({ list_browser_paths: async () => '[]' }, () => new EventTarget(), () => runtime.promise);
  t.after(() => {
    clangd.close();
    runtime.resolve({});
    delete globalThis.crossOriginIsolated;
  });
  await clangd.processOpen({ command: 'clangd', cwd: '/home/web' });
  assert.equal(await clangd.sdkFiles.fs('metadata', { path: SDK_ROOT + '/usr/include/unknown.h' }), null);
});

test('a header still opens when browser storage cannot save it', async () => {
  const bytes = Uint8Array.of(1, 2, 3);
  let queries = 0;
  const files = new ClangHeaders(async () => { queries++; return bytes; }, {
    open: async () => ({ keys: async () => [], match: async () => undefined,
      put: async () => { throw new Error('Quota exceeded'); } }),
  });
  const path = SDK_ROOT + '/usr/include/stdarg.h';
  assert.deepEqual(await files.fs('read', { path }), bytes);
  assert.deepEqual(await files.fs('read', { path }), bytes);
  assert.equal(queries, 1);
});

test('folder snapshots skip oversized files before reading and preserve the remaining byte budget', async t => {
  const reads = [];
  const entries = [['large.hpp', 24 * 1024 * 1024], ['lost.hpp', 6], ['one.hpp', 6],
    ['too-long.hpp', 5], ['two.hpp', 4]];
  const handles = entries.map(([name, size]) => ({
    kind: 'file', name,
    async getFile() {
      return { size, async arrayBuffer() {
        reads.push(name);
        if (name === 'lost.hpp') throw new Error('File changed');
        return new ArrayBuffer(size);
      } };
    },
  }));
  const folders = new LocalFolders();
  globalThis.zedLocalFolders = folders;
  t.after(() => { delete globalThis.zedLocalFolders; });
  const root = await folders.mount({ kind: 'directory', name: 'snapshot',
    async *values() { yield* handles; },
    async getFileHandle(name) { return handles.find(entry => entry.name === name); },
  });
  const files = await projectFiles({}, root, () => true, () => true, MAX_PROJECT - 10);
  assert.deepEqual(files.map(([path, data]) => [path.slice(root.length + 1), data.length]), [['one.hpp', 6], ['two.hpp', 4]]);
  assert.equal(await readLanguageFile({}, root, root + '/large.hpp'), undefined);
  assert.deepEqual(reads, ['lost.hpp', 'one.hpp', 'two.hpp']);
  assert.deepEqual(await folders.listFiles(root, () => true, 2), [root + '/large.hpp', root + '/lost.hpp']);
});

test('compiler inputs remain discoverable after four thousand unrelated project files', async () => {
  const root = '/home/web/large';
  const header = root + '/include/widget';
  const names = Array.from({ length: 4100 }, (_, i) => root + '/asset' + i + '.bin');
  const reads = [];
  const zed = {
    list_browser_paths: () => JSON.stringify([...names, header].map(path => ({ path, size: 1 }))),
    read_browser_file(path) { reads.push(path); return Uint8Array.of(1); },
  };
  const files = await projectFiles(zed, root, () => true, () => true, MAX_PROJECT - 2, path => path === header);
  assert.deepEqual(files.map(([path]) => path), [header, names[0]]);
  assert.deepEqual(reads, [header, names[0]]);
});

test('a full snapshot stops traversing the selected folder', async t => {
  const folders = new LocalFolders();
  globalThis.zedLocalFolders = folders;
  t.after(() => { delete globalThis.zedLocalFolders; });
  let visited = 0;
  const root = await folders.mount({ kind: 'directory', name: 'many-files',
    async *values() {
      for (let i = 0; i < 100; ++i) {
        visited++;
        yield { kind: 'file', name: i + '.h', getFile: async () => new Blob(['x']) };
      }
    },
  });
  const files = await projectFiles({}, root, () => true, () => true, MAX_PROJECT - 16);
  assert.equal(files.length, 16);
  assert.equal(visited, 16);
});

test('browser snapshots visit only project source directories and check metadata before reading', async () => {
  const root = '/home/web/example', reads = [], visited = [];
  const header = root + '/include/keep.h', big = root + '/big.h';
  const zed = {
    async terminal_project_fs(cwd, operation, args) {
      assert.equal(cwd, root);
      const [path] = JSON.parse(args);
      if (operation === 'list') {
        visited.push(path);
        if (path === root) return JSON.stringify([root + '/target', 'd', root + '/.git', 'd',
          root + '/include', 'd', big, 'f']);
        assert.equal(path, root + '/include');
        return JSON.stringify([header, 'f']);
      }
      assert.equal(operation, 'metadata');
      return JSON.stringify(['f', String(path === big ? 8 * 1024 * 1024 : 3)]);
    },
    async read_browser_file(path) { reads.push(path); return Uint8Array.of(1, 2, 3); },
  };
  const files = await projectFiles(zed, root, () => true);
  assert.deepEqual(files.map(([path]) => path), [header]);
  assert.deepEqual(visited, [root, root + '/include']);
  assert.deepEqual(reads, [header]);
});

test('the shipped clangd instantiates with a 144 MiB heap under a 192 MiB reservation limit', async t => {
  const wasm = await readFile(new URL('../editor/runtime/clangd/clangd.wasm.gz', import.meta.url));
  const module = await WebAssembly.compile(gunzipSync(wasm));
  const Memory = WebAssembly.Memory;
  const requests = [];
  t.mock.method(WebAssembly, 'Memory', function (options) {
    requests.push(options.maximum);
    if (options.maximum > 3072) throw new RangeError('Reservation refused');
    return new Memory(options);
  });
  const memory = allocateSharedMemory(2304, 3072);
  assert.equal(memory.buffer.byteLength, 144 * 1024 * 1024);
  assert.deepEqual(requests, [16384, 8192, 4096, 3072]);
  const imports = {};
  for (const { module: namespace, name, kind } of WebAssembly.Module.imports(module)) {
    imports[namespace] ??= {};
    imports[namespace][name] = kind === 'memory' ? memory : () => 0;
  }
  const instance = new WebAssembly.Instance(module, imports);
  assert.equal(typeof instance.exports.__main_argc_argv, 'function');
});

test('a fresh clangd bridge starts offline and drops a damaged cached download', async t => {
  const bytes = await readFile(new URL('../editor/runtime/clangd/clangd.wasm.gz', import.meta.url));
  const version = createHash('sha256').update(bytes).digest('hex');
  const url = '/editor/runtime/clangd/clangd.wasm.gz?v=' + version;
  const entries = new Map();
  const cache = {
    match: async key => entries.get(key)?.clone(),
    put: async (key, response) => entries.set(key, response),
    keys: async () => [...entries.keys()].map(key => new Request(new URL(key, 'https://editor.example'))),
    delete: async key => entries.delete(key),
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: async () => cache } });
  t.after(() => previous ? Object.defineProperty(globalThis, 'caches', previous) : delete globalThis.caches);
  const fetch = t.mock.method(globalThis, 'fetch', async key => {
    assert.equal(key, url);
    return new Response(bytes);
  });
  const start = () => new BrowserClangd({}).prepareRuntime();
  assert.ok((await start()).module instanceof WebAssembly.Module);
  fetch.mock.mockImplementation(() => { throw new Error('offline'); });
  assert.ok((await start()).module instanceof WebAssembly.Module);
  assert.equal(fetch.mock.callCount(), 1);
  entries.set(url, new Response('invalid gzip'));
  await assert.rejects(start());
  assert.equal(entries.has(url), false);
  fetch.mock.mockImplementation(async () => new Response(bytes));
  assert.ok((await start()).module instanceof WebAssembly.Module);
});

test('clangd uses browser build flags when the project has no Clang configuration', () => {
  const root = '/home/web';
  const configPath = `${root}/.zed/browser-build.json`;
  const encode = settings => new TextEncoder().encode(JSON.stringify(settings));
  const files = [[configPath, encode({
    cStandard: 'c23', cppStandard: 'gnu++23', defines: ['LABEL="two words"'], includeDirectories: ['include path'],
  })]];
  const [common, c, cpp] = new TextDecoder().decode(projectBuildFlags(root, files)).trim().split('\n---\n').map(JSON.parse);
  assert.ok(common.CompileFlags.Add.includes('-DLABEL="two words"'));
  assert.ok(common.CompileFlags.Add.includes(`-I${root}/include path`));
  assert.deepEqual(c.CompileFlags.Add, ['-std=c23']);
  assert.deepEqual(cpp.CompileFlags.Add, ['-std=gnu++23']);
  for (const name of ['.clangd', 'build/compile_commands.json', 'compile_flags.txt']) {
    assert.equal(projectBuildFlags(root, [...files, [`${root}/${name}`, new Uint8Array()]]), undefined);
  }
  assert.equal(projectBuildFlags(root, [[configPath, encode({ args: ['value'] })]]), undefined);
  assert.equal(projectBuildFlags(root, [[configPath, encode({ defines: 'DEBUG' })]]), undefined);
});

test('live browser flags respect real Clang configuration through edits and deletions', () => {
  const root = '/home/web';
  const config = root + '/.clangd';
  const settings = root + '/.zed/browser-build.json';
  const flags = new ProjectFlagFiles(root, []);
  const disk = new Map();
  const write = (path, bytes) => bytes === null ? disk.delete(path) : disk.set(path, bytes);
  const sync = (path, text) => flags.mirror(path, text === null ? null : new TextEncoder().encode(text), write);
  const contents = () => new TextDecoder().decode(disk.get(config));
  assert.equal(sync(settings, '{"defines":["FIRST"]}'), true);
  assert.match(contents(), /-DFIRST/);
  assert.equal(sync(config, null), false);
  assert.match(contents(), /-DFIRST/);
  assert.equal(sync(settings, '{"defines":["FIRST"],"args":["run"]}'), false);
  assert.equal(sync(config, 'CompileFlags: {Add: [-DNATIVE]}'), true);
  assert.equal(sync(settings, '{"defines":["NEXT"]}'), false);
  assert.equal(contents(), 'CompileFlags: {Add: [-DNATIVE]}');
  assert.equal(sync(root + '/build/compile_commands.json', '[]'), false);
  assert.equal(sync(config, null), false);
  assert.equal(disk.has(config), false);
  assert.equal(sync(root + '/build/compile_commands.json', null), true);
  assert.match(contents(), /-DNEXT/);
  assert.equal(sync(settings, '{'), true);
  assert.equal(disk.has(config), false);
  assert.equal(sync(settings, null), false);
});

test('clangd mirrors browser files and preserves ordinary stdio LSP', async context => {
  const worker = new EventTarget();
  const messages = [];
  const bytes = new TextEncoder().encode('int score = 3;');
  worker.postMessage = data => {
    messages.push(data);
    if (data.type === 'start') worker.dispatchEvent(new MessageEvent('message', { data: { type: 'ready' } }));
  };
  worker.terminate = () => {};
  const zed = {
    list_browser_paths: async () => JSON.stringify([
      '/home/web/code.cpp', '/home/web/.config/zed/settings.json',
      '/home/web/.git/config', '/host/private.cpp', '/home/web/../other.cpp',
    ].map(path => ({ path }))),
    read_browser_file: async path => {
      assert.equal(path, '/home/web/code.cpp');
      return bytes;
    },
  };
  globalThis.crossOriginIsolated = true;
  globalThis.window = { addEventListener() {} };
  context.after(() => {
    delete globalThis.crossOriginIsolated;
    delete globalThis.zedHost;
    delete globalThis.window;
  });
  const clangd = new BrowserClangd(zed, () => worker, compileTestModule);
  installNativeHost({}, clangd);
  const host = globalThis.zedHost;
  const { id } = await host.processOpen({ command: 'clangd', cwd: '/home/web' });
  context.after(() => clangd.close());
  assert.ok(clangd.owns(id));
  assert.throws(() => host.processOpen({ command: 'sh', cwd: '/home/web' }), /not available/);

  const initialize = lspFrame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { rootUri: 'file:///home/web' } });
  await host.processWrite(id, initialize.subarray(0, 19));
  await host.processWrite(id, initialize.subarray(19));
  assert.deepEqual(messages[0].files, [['/home/web/code.cpp', bytes]]);
  assert.equal(messages[1].message.params.initializationOptions.fallbackFlags[0], '--target=wasm32-wasi');

  const read = host.processRead(id);
  const response = { jsonrpc: '2.0', id: 1, result: { capabilities: { hoverProvider: true } } };
  worker.dispatchEvent(new MessageEvent('message', { data: { type: 'lsp', message: response } }));
  assert.deepEqual(new LspFrames().push((await read).stdout), [response]);

  await host.processWrite(id, lspFrame({
    jsonrpc: '2.0',
    method: 'textDocument/didSave',
    params: { textDocument: { uri: 'file:///home/web/code.cpp' }, text: 'int x = 4;' },
  }));
  assert.equal(messages[2].path, '/home/web/code.cpp');
  assert.equal(new TextDecoder().decode(messages[2].bytes), 'int x = 4;');
  assert.equal(messages[3].message.method, 'textDocument/didSave');

  const rootStyle = '/home/web/.clang-format';
  const nestedStyle = '/home/web/src/_clang-format';
  const rules = new Map([[rootStyle, new TextEncoder().encode('IndentWidth: 3')]]);
  context.mock.method(zed, 'read_browser_file', async path => {
    if (path === '/home/web/_clang-format') throw new Error('Permission denied');
    if (!rules.has(path)) throw new DOMException('Missing file', 'NotFoundError');
    return rules.get(path);
  });
  const formatParams = { textDocument: { uri: 'file:///home/web/src/code.cpp' }, options: {} };
  const range = { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } };
  rules.set(nestedStyle, new TextEncoder().encode('IndentWidth: 5'));
  await host.processWrite(id, lspFrame({ jsonrpc: '2.0', id: 2, method: 'textDocument/rangeFormatting',
    params: { ...formatParams, range } }));
  assert.deepEqual(new Map(messages.at(-1).message.formatFiles), new Map([
    ['/home/web/src/.clang-format', null], [nestedStyle, rules.get(nestedStyle)], [rootStyle, rules.get(rootStyle)],
  ]));
  rules.delete(nestedStyle);
  await host.processWrite(id, lspFrame({ jsonrpc: '2.0', id: 3, method: 'textDocument/formatting', params: formatParams }));
  assert.equal(new Map(messages.at(-1).message.formatFiles).get(nestedStyle), null);

  await host.processKill(id);
  assert.equal((await host.processRead(id)).ended, true);
});

test('same-language projects keep independent workers and skip unrelated assets', async context => {
  const roots = ['/home/web/one', '/home/web/two'];
  const reads = [];
  const workers = [];
  let compilations = 0;
  const zed = {
    async list_browser_paths() {
      return JSON.stringify(roots.flatMap(root => [
        { path: `${root}/main.cpp` }, { path: `${root}/.clang-format` }, { path: `${root}/assets/logo.png` },
        { path: `${root}/node_modules/addon.cpp` },
      ]));
    },
    async read_browser_file(path) { reads.push(path); return new Uint8Array(1); },
  };
  const clangd = new BrowserClangd(zed, () => {
    const worker = new EventTarget();
    worker.messages = [];
    worker.postMessage = message => {
      worker.messages.push(message);
      if (message.type === 'start') worker.dispatchEvent(new MessageEvent('message', { data: { type: 'ready' } }));
    };
    worker.terminate = () => { worker.stopped = true; };
    workers.push(worker);
    return worker;
  }, () => {
    compilations++;
    return compileTestModule();
  });
  globalThis.crossOriginIsolated = true;
  context.after(() => { clangd.close(); delete globalThis.crossOriginIsolated; });
  const [first, second] = await Promise.all(roots.map(cwd => clangd.processOpen({ command: 'clangd', cwd })));
  assert.notEqual(first.id, second.id);
  await Promise.all([first, second].map(({ id }) => clangd.processWrite(id, lspFrame({
    jsonrpc: '2.0', id: 1, method: 'initialize', params: {},
  }))));
  assert.deepEqual(reads.sort(), roots.flatMap(root => [`${root}/.clang-format`, `${root}/main.cpp`]));
  assert.deepEqual(workers.map(worker => worker.messages[0].root), roots);
  assert.equal(compilations, 1);
  assert.ok(workers[0].messages[0].module instanceof WebAssembly.Module);
  assert.equal(workers[0].messages[0].module, workers[1].messages[0].module);
  await clangd.processClose(first.id);
  assert.equal(workers[0].stopped, true);
  assert.equal(workers[1].stopped, undefined);
});

test('restored editors wait for the workspace filesystem before initializing LSP', async context => {
  let workspaceReady = false;
  let snapshots = 0;
  const zed = {
    workspace_ready: () => workspaceReady,
    async list_browser_paths() {
      if (!workspaceReady) throw 'Workspace window is not ready';
      snapshots++;
      return '[]';
    },
  };
  const worker = new EventTarget();
  const messages = [];
  worker.terminate = () => {};
  worker.postMessage = message => {
    messages.push(message);
    if (message.type === 'start') worker.dispatchEvent(new MessageEvent('message', { data: { type: 'ready' } }));
  };
  const clangd = new BrowserClangd(zed, () => worker, compileTestModule);
  globalThis.crossOriginIsolated = true;
  context.after(() => { clangd.close(); delete globalThis.crossOriginIsolated; });
  const { id } = await clangd.processOpen({ command: 'clangd', cwd: '/home/web' });
  const initialize = clangd.processWrite(id, lspFrame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  assert.deepEqual(messages, []);
  workspaceReady = true;
  await initialize;
  assert.equal(snapshots, 1);
  assert.equal(messages[0].type, 'start');
  assert.equal(messages[1].message.method, 'initialize');
});

test('a failed clangd download can be retried after restarting the server', async context => {
  let compilations = 0;
  const clangd = new BrowserClangd({ list_browser_paths: async () => '[]' }, () => {
    const worker = new EventTarget();
    worker.terminate = () => {};
    worker.postMessage = ({ type }) => {
      if (type === 'start') worker.dispatchEvent(new MessageEvent('message', { data: { type: 'ready' } }));
    };
    return worker;
  }, async () => {
    if (++compilations === 1) throw new Error('Could not download clangd.');
    return compileTestModule();
  });
  globalThis.crossOriginIsolated = true;
  context.after(() => { clangd.close(); delete globalThis.crossOriginIsolated; });
  const options = { command: 'clangd', cwd: '/home/web' };
  const first = await clangd.processOpen(options);
  const failed = await clangd.processRead(first.id);
  assert.equal(failed.exitCode, 1);
  assert.match(new TextDecoder().decode(failed.stderr), /Could not download clangd/);

  const second = await clangd.processOpen(options);
  await clangd.processWrite(second.id, lspFrame({ jsonrpc: '2.0', id: 1, method: 'initialize' }));
  assert.equal(compilations, 2);
});

test('WebKit starts isolated language workers in sequence and reports a failed startup', async context => {
  const navigatorProperty = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 AppleWebKit/605.1.15 Mobile/15E148', serviceWorker: { controller: {} } },
  });
  globalThis.crossOriginIsolated = true;
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const started = [];
  const module = await compileTestModule();
  const clangd = new BrowserClangd({ list_browser_paths: async () => '[]' }, () => {
    const worker = new EventTarget();
    worker.postMessage = data => { if (data.type === 'start') started.push(worker); };
    worker.terminate = () => {};
    return worker;
  }, async () => module);
  context.after(() => {
    clangd.close();
    if (navigatorProperty) Object.defineProperty(globalThis, 'navigator', navigatorProperty);
    else delete globalThis.navigator;
    delete globalThis.crossOriginIsolated;
  });

  const first = await clangd.processOpen({ command: 'clangd', cwd: '/home/web/one' });
  const second = await clangd.processOpen({ command: 'clangd', cwd: '/home/web/two' });
  const initialize = lspFrame({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  const firstWrite = clangd.processWrite(first.id, initialize);
  const firstFailed = assert.rejects(firstWrite, /Could not start isolated worker/);
  const secondWrite = clangd.processWrite(second.id, initialize);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started.length, 1);
  context.mock.timers.tick(80000);
  started[0].dispatchEvent(new MessageEvent('message', {
    data: { type: 'failed', message: 'Could not start isolated worker' },
  }));
  await firstFailed;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started.length, 2);
  // The second server spent 80 seconds queued and 20 seconds starting.
  context.mock.timers.tick(20000);
  started[1].dispatchEvent(new MessageEvent('message', { data: { type: 'ready' } }));
  await secondWrite;
});

test('a replacement worker receives the original project and pending initialize request', async t => {
  const starts = [];
  const workers = [];
  const writes = [];
  let reads = 0;
  let compilations = 0;
  const zed = {
    async list_browser_paths() { return JSON.stringify([{ path: '/home/web/main.cpp' }]); },
    async read_browser_file() { reads++; return Uint8Array.of(10); },
  };
  const clangd = new BrowserClangd(zed, () => {
    const worker = new EventTarget();
    workers.push(worker);
    worker.terminate = () => { worker.stopped = true; };
    worker.postMessage = message => {
      if (message.type !== 'start') {
        writes.push({ worker, message });
        return;
      }
      starts.push(message);
      queueMicrotask(() => {
        if (workers.length === 1) {
          worker.dispatchEvent(new Event('error'));
          worker.dispatchEvent(new Event('messageerror'));
        } else {
          worker.dispatchEvent(new MessageEvent('message', { data: { type: 'ready' } }));
        }
      });
    };
    return worker;
  }, () => { compilations++; return compileTestModule(); });
  globalThis.crossOriginIsolated = true;
  t.after(() => { clangd.close(); delete globalThis.crossOriginIsolated; });
  const { id } = await clangd.processOpen({ command: 'clangd', cwd: '/home/web' });
  await clangd.processWrite(id, lspFrame({ jsonrpc: '2.0', id: 17, method: 'initialize', params: {} }));
  assert.equal(reads, 1);
  assert.equal(compilations, 1);
  assert.equal(starts.length, 2);
  assert.equal(starts[1], starts[0]);
  assert.equal(workers[0].stopped, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].worker, workers[1]);
  assert.equal(writes[0].message.message.id, 17);

  workers[1].dispatchEvent(new Event('error'));
  const result = await clangd.processRead(id);
  assert.equal(result.exitCode, 1);
  assert.match(new TextDecoder().decode(result.stderr), /clangd worker failed/);
  assert.equal(workers.length, 2);
});

test('repeated opaque worker startup errors end the process after one retry', async t => {
  let attempts = 0;
  const clangd = new BrowserClangd({ list_browser_paths: async () => '[]' }, () => {
    attempts++;
    const worker = new EventTarget();
    worker.terminate = () => {};
    worker.postMessage = () => queueMicrotask(() => worker.dispatchEvent(new Event('error')));
    return worker;
  }, compileTestModule);
  globalThis.crossOriginIsolated = true;
  t.after(() => { clangd.close(); delete globalThis.crossOriginIsolated; });
  const { id } = await clangd.processOpen({ command: 'clangd', cwd: '/home/web' });
  const result = await clangd.processRead(id);
  assert.equal(result.exitCode, 1);
  assert.match(new TextDecoder().decode(result.stderr), /clangd worker failed/);
  assert.equal(attempts, 2);
});
