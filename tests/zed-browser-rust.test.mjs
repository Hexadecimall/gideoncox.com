import assert from 'node:assert/strict';
import test from 'node:test';
import { browserRustProject, SYSROOT } from '../editor/runtime/rust/project.js';
import { allocateRustMemory } from '../editor/runtime/rust/shared-memory.js';
import { BrowserRust } from '../assets/js/zed/browser-rust.js';

const root = '/home/web';
const bytes = new TextEncoder();
const fileMap = entries => new Map(Object.entries(entries).map(([name, text]) => [root + '/' + name, bytes.encode(text)]));

test('Rust workers keep their initial memory and use the largest available reservation', t => {
  let available = 16384;
  const attempts = [];
  const rejected = new RangeError('out of memory');
  const unsupported = new TypeError('shared memory unavailable');
  t.mock.method(WebAssembly, 'Memory', function (options) {
    attempts.push(options.maximum);
    if (available === null) throw unsupported;
    if (options.maximum > available) throw rejected;
    return options;
  });
  assert.deepEqual(allocateRustMemory(1024), { initial: 1024, maximum: 16384, shared: true });
  available = 5000;
  assert.deepEqual(allocateRustMemory(512), { initial: 512, maximum: 4096, shared: true });
  assert.deepEqual(attempts.splice(0), [16384, 16384, 8192, 4096]);
  available = 0;
  assert.throws(() => allocateRustMemory(1024), error => error === rejected);
  assert.deepEqual(attempts.splice(0), [16384, 8192, 4096, 2048, 1024]);
  available = null;
  assert.throws(() => allocateRustMemory(512), error => error === unsupported);
  assert.deepEqual(attempts, [16384]);
});

test('Rust accepts explicit rust-project.json and supplies a local sysroot', () => {
  const crates = [{ root_module: 'code.rs', edition: '2021', deps: [] }];
  const files = fileMap({ 'rust-project.json': JSON.stringify({ crates }), 'code.rs': '' });
  assert.deepEqual(browserRustProject(files, root), { sysroot_src: SYSROOT, crates });
});

test('Rust links declared and discovered Cargo benchmarks to the library and dev dependencies', () => {
  const files = fileMap({
    'Cargo.toml': '[package]\nname="widget"\nedition="2021"\n'
      + '[dev-dependencies]\nhelper={path="helper"}\n[[bench]]\nname="custom"\npath="perf/measure.rs"\nharness=false',
    'src/lib.rs': '', 'perf/measure.rs': '', 'benches/latency.rs': '', 'benches/throughput/main.rs': '',
    'benches/throughput/support.rs': '', 'helper/Cargo.toml': '[package]\nname="helper"', 'helper/src/lib.rs': '',
  });
  for (const auto of [true, false]) {
    const manifest = new TextDecoder().decode(files.get(root + '/Cargo.toml'));
    if (!auto) files.set(root + '/Cargo.toml', bytes.encode(manifest.replace('edition="2021"', 'edition="2021"\nautobenches=false')));
    const { crates } = browserRustProject(files, root);
    const benches = crates.filter(crate => crate.cfg.includes('test'));
    assert.deepEqual(benches.map(crate => crate.display_name), auto ? ['custom', 'latency', 'throughput'] : ['custom']);
    for (const bench of benches) assert.deepEqual(bench.deps.map(dep => crates[dep.crate].display_name), ['helper', 'widget']);
  }
});

test('Rust links declared and discovered Cargo examples to their package library', () => {
  const files = fileMap({
    'src/lib.rs': '', 'examples/single.rs': '', 'examples/multi/main.rs': '',
    'examples/multi/helper.rs': '', 'examples/custom.rs': '', 'samples/start.rs': '',
  });
  for (const [options, discover] of [['edition="2021"', true], ['edition="2021"\nautoexamples=false', false], ['edition="2015"', false]]) {
    files.set(root + '/Cargo.toml', bytes.encode('[package]\nname="widget"\n' + options
      + '\n[[example]]\nname="custom"\npath="samples/start.rs"'));
    const { crates: [lib, ...examples] } = browserRustProject(files, root);
    assert.equal(lib.display_name, 'widget');
    const paths = ['samples/start.rs', ...(discover ? ['examples/single.rs', 'examples/multi/main.rs'] : [])];
    assert.deepEqual(examples.map(crate => crate.root_module), paths.map(path => root + '/' + path));
    for (const example of examples) assert.deepEqual(example.deps, [{ crate: 0, name: 'widget' }]);
  }
});

test('Rust analyzes integration test roots with test cfg, library and dev dependencies', () => {
  const manifest = '[package]\nname="widget"\nedition="2021"\n[dev-dependencies]\n'
    + 'helper={path="helper"}\n[[test]]\nname="api"\npath="checks/api.rs"';
  const files = fileMap({
    'Cargo.toml': manifest, 'src/lib.rs': '', 'checks/api.rs': '', 'tests/smoke.rs': '',
    'tests/multi/main.rs': '', 'tests/multi/util.rs': '', 'tests/api.rs': '',
    'helper/Cargo.toml': '[package]\nname="helper"', 'helper/src/lib.rs': '',
  });
  const { crates } = browserRustProject(files, root);
  const tests = crates.filter(crate => crate.cfg.includes('test'));
  assert.deepEqual(tests.map(crate => crate.root_module), ['checks/api.rs', 'tests/smoke.rs', 'tests/multi/main.rs']
    .map(path => root + '/' + path));
  for (const target of tests) assert.deepEqual(target.deps.map(dep => dep.name), ['helper', 'widget']);
  files.set(root + '/Cargo.toml', bytes.encode(manifest.replace('edition="2021"', 'edition="2021"\nautotests=false')));
  assert.deepEqual(browserRustProject(files, root).crates.filter(crate => crate.cfg.includes('test'))
    .map(crate => crate.root_module), [root + '/checks/api.rs']);
});

test('Rust links workspace libraries, binaries and local path dependencies', () => {
  const files = fileMap({
    'Cargo.toml': `[workspace]
members = ["app", "util"]
[workspace.package]
edition = "2024"
[workspace.dependencies]
shared = { path = "util" }`,
    'app/Cargo.toml': `[package]
name = "app-name"
edition.workspace = true
[dependencies]
shared.workspace = true
outside = { path = "../../outside" }
[features]
default = ["trace"]
trace = []`,
    'app/src/lib.rs': '',
    'app/src/main.rs': '',
    'util/Cargo.toml': '[package]\nname = "util"\n',
    'util/src/lib.rs': '',
  });
  const { crates } = browserRustProject(files, root);
  assert.deepEqual(crates.map(crate => crate.root_module), [
    '/home/web/app/src/lib.rs', '/home/web/app/src/main.rs', '/home/web/util/src/lib.rs',
  ]);
  assert.equal(crates[0].edition, '2024');
  assert.deepEqual(crates[0].deps, [{ crate: 2, name: 'shared' }]);
  assert.deepEqual(crates[1].deps, [{ crate: 2, name: 'shared' }, { crate: 0, name: 'app_name' }]);
  assert.deepEqual(crates[1].cfg, ['feature="default"', 'feature="trace"']);
});

test('new Rust files work without a manifest and folded browser paths stay local', () => {
  const files = fileMap({ 'main.rs': 'mod helper;', 'helper.rs': '' });
  assert.deepEqual(browserRustProject(files, root).crates.map(crate => crate.root_module), ['/home/web/main.rs']);
  const service = new BrowserRust({});
  assert.equal(service.accepts({ command: 'rust-analyzer', cwd: root }), true);
  assert.equal(service.accepts({ command: 'rust-analyzer', cwd: root + '/../host' }), false);
  assert.equal(service.accepts({ command: 'rust-analyzer', cwd: '/native' }), false);
});

test('Rust analysis scopes generated files, environment and build dependencies to the right crates', () => {
  const files = fileMap({
    'Cargo.toml': '[package]\nname = "app"\n[build-dependencies]\ngenerator = { path = "generator" }',
    'build.rs': '', 'src/main.rs': '',
    'generator/Cargo.toml': '[package]\nname = "generator"\n',
    'generator/src/lib.rs': '',
  });
  const out = '/zed-generated/1/0';
  const outputs = new Map([[root + '/Cargo.toml', {
    env: { OUT_DIR: out, BUILD_CHANNEL: 'browser' }, cfg: ['browser_generated'],
  }]]);
  const { crates: [app, script, generator] } = browserRustProject(files, root, outputs);
  assert.equal(app.env.OUT_DIR, out);
  assert.equal(app.env.BUILD_CHANNEL, 'browser');
  assert.deepEqual(app.cfg, ['browser_generated']);
  assert.deepEqual(app.source.include_dirs, [root, out]);
  assert.deepEqual(app.deps, []);
  assert.deepEqual(script.deps, [{ crate: 2, name: 'generator' }]);
  assert.equal(script.env.OUT_DIR, undefined);
  assert.equal(generator.env.OUT_DIR, undefined);
});

test('Cargo build output updates only the matching Rust worktree and removes old output', async () => {
  const service = new BrowserRust({});
  const messages = [[], []];
  for (const [index, project] of [root + '/app', root + '/other'].entries()) {
    service.running.set(index, {
      root: project, ready: Promise.resolve(true), exitCode: null,
      worker: { postMessage: message => messages[index].push(message) },
    });
  }
  const output = { manifest: 'app/Cargo.toml', env: [], cfg: [], files: [] };
  service.publishBuild(root, { manifests: [output.manifest], packages: [output] });
  await Promise.resolve();
  const generatedDir = messages[0][0].packages[0].generatedDir;
  assert.match(generatedDir, /^\/zed-generated\/[0-9a-f-]+$/);
  await service.refreshBuildOutput(service.running.get(0));
  assert.equal(messages[0].pop().packages[0].generatedDir, generatedDir);
  assert.deepEqual(messages[0], [{ type: 'build-output', packages: [
    { ...output, manifest: root + '/app/Cargo.toml', root, generatedDir },
  ] }]);
  assert.deepEqual(messages[1], []);
  service.publishBuild(root, { manifests: [output.manifest], packages: [] });
  await Promise.resolve();
  assert.deepEqual(messages[0].at(-1), { type: 'build-output', packages: [] });
  assert.deepEqual(messages[1], []);
});

test('generated definitions open the exact requested files from the answering build', async () => {
  const files = new Map();
  const service = new BrowserRust({
    async read_browser_file(path) {
      if (!files.has(path)) throw new Error('Missing file');
      return files.get(path);
    },
    async write_browser_file(path, content) { files.set(path, content); },
  });
  const earlier = '/zed-generated/first/1/0/api file.rs';
  const later = '/zed-generated/second/1/0/api file.rs';
  const other = '/home/web/src/main.rs';
  const location = path => ({ targetUri: 'file://' + encodeURI(path) });
  const oldBytes = bytes.encode('pub const VALUE: u32 = 1;');
  const newBytes = bytes.encode('pub const VALUE: u32 = 2;');
  await service.prepareLocations([location(earlier), location(other)], root,
    [[earlier, oldBytes], [later, newBytes], [other, oldBytes]]);
  assert.deepEqual([...files], [[earlier, oldBytes]]);
  const edited = bytes.encode('// edited');
  files.set(earlier, edited);
  await service.prepareLocations([location(later), location(earlier)], root, [[later, newBytes], [earlier, oldBytes]]);
  assert.deepEqual([...files], [[earlier, edited], [later, newBytes]]);
});

test('registry locations open the compiled crate version on demand and preserve edits', async () => {
  const relative = '/workspace/src/lib.rs';
  const base = '/cargo-home/registry/src/index/crate-1.2.3';
  const source = base + '/src/lib.rs';
  const content = bytes.encode('pub fn answer() -> u32 { 42 }');
  const library = { name: 'crate', source, base, cfg: [], edition: '2021', files: [[source, content]] };
  const registry = { libraries: [library], links: [{ source: relative, deps: [['alias', source]] }] };
  const disk = new Map();
  const service = new BrowserRust({
    async write_browser_file(path, value) { disk.set(path, value); },
    async read_browser_file(path) {
      if (!disk.has(path)) throw new Error('Missing file');
      return disk.get(path);
    },
  });
  service.publishRegistry(root, '/workspace', registry);
  assert.equal(service.snapshotsFor(root + '/unrelated').length, 0);
  const files = fileMap({ 'Cargo.toml': '[package]\nname="sample"', 'src/lib.rs': '' });
  const { crates } = browserRustProject(files, root, new Map(), service.snapshotsFor(root));
  assert.equal(crates[1].is_workspace_member, false);
  assert.deepEqual(crates[0].deps, [{ crate: 1, name: 'alias' }]);
  assert.equal(disk.size, 0);
  const result = [{ targetUri: 'file://' + source }];
  await service.prepareLocations(result, root);
  assert.deepEqual(disk.get(source), content);
  const edited = bytes.encode('// edited');
  disk.set(source, edited);
  await service.prepareLocations(result, root);
  assert.deepEqual(disk.get(source), edited);
  service.publishRegistry(root, '/workspace', { libraries: [], links: [] });
  assert.equal(service.snapshotsFor(root).length, 0);
});

test('concurrent Cargo builds invalidate only their own pending registry restores', async () => {
  const service = new BrowserRust({});
  const updates = [];
  const server = { root, ready: Promise.resolve(true), exitCode: null, worker: {
    postMessage(message) { if (message.type === 'registry') updates.push(message.snapshots); },
  } };
  service.running.set(1, server);
  const registry = name => ({ libraries: [], links: [{ source: '/workspace/src/lib.rs', deps: [[name, name]] }] });
  const build = (name, graph) => service.publishBuild(root + '/' + name, {
    workspace: '/workspace', registry: graph, manifests: [], packages: [],
  });
  const gate = Promise.withResolvers();
  const restoring = service.restoreProject(server, [], async (_project, _files, accept) => {
    await gate.promise;
    for (const name of ['first', 'second', 'rebuilt', 'removed']) {
      accept(root + '/' + name, '/workspace', registry('cached'));
    }
  });
  build('rebuilt', registry('new'));
  build('removed', { libraries: [], links: [] });
  await Promise.resolve();
  gate.resolve();
  await restoring;
  await service.refreshRegistry(server);
  assert.deepEqual(updates.map(snapshots => snapshots.map(s => s.root.slice(root.length + 1))), [
    ['rebuilt'], ['rebuilt', 'first', 'second'],
  ]);
  assert.equal(service.snapshotsFor(root + '/rebuilt')[0].links[0].deps[0][0], 'new');
  assert.deepEqual(service.snapshotsFor(root + '/removed'), []);
});

test('restoring registry sources requires matching Cargo inputs and Rust toolchain versions', async () => {
  const { cargoFingerprint } = await import('../editor/runtime/rust/registry-cache.js');
  const versions = Object.fromEntries(['cargo.wasm.gz', 'rustc.wasm.gz', 'clippy-driver.wasm.gz',
    'rust-sysroot.tar.gz', 'rust-host-sysroot.tar.gz'].map(name => [name, 'a'.repeat(64)]));
  const manifest = ['Cargo.toml', '[dependencies]\nitoa="1"'];
  const files = fileMap(Object.fromEntries([manifest, ['src/lib.rs', ''], ['.cargo/config', '']]));
  const lock = [root + '/Cargo.lock', bytes.encode('version = 4')];
  const built = await cargoFingerprint(root, files, lock, versions);
  const persisted = new Map([lock, ...files]);
  persisted.set(root + '/src/lib.rs', bytes.encode('pub fn foo() {}'));
  assert.equal(await cargoFingerprint(root, persisted, undefined, versions), built);
  for (const [path, contents] of [['Cargo.toml', ''], ['Cargo.lock', 'version=3'], ['.cargo/config', 'other'],
    ['member/Cargo.toml', ''], ['.cargo/config.toml', '']]) {
    const changed = new Map(persisted).set(root + '/' + path, bytes.encode(contents));
    assert.notEqual(await cargoFingerprint(root, changed, undefined, versions), built);
  }
  assert.notEqual(await cargoFingerprint(root, persisted, undefined, {
    ...versions, 'rustc.wasm.gz': 'b'.repeat(64),
  }), built);
  const workspaces = fileMap({
    'first/Cargo.toml': '', 'first/Cargo.lock': 'first', 'second/Cargo.toml': '',
    'shared/Cargo.toml': '', '.cargo/config.toml': '',
  });
  const firstKey = () => cargoFingerprint(root, workspaces, undefined, versions, root + '/first', [root + '/shared/Cargo.toml']);
  const first = await firstKey();
  workspaces.set(root + '/second/Cargo.lock', bytes.encode('unrelated'));
  assert.equal(await firstKey(), first);
  workspaces.set(root + '/shared/Cargo.toml', bytes.encode('changed path dependency'));
  assert.notEqual(await firstKey(), first);

  const fromTools = () => cargoFingerprint(root, workspaces, undefined, versions, root + '/first', [], root + '/tools');
  const fromToolsKey = await fromTools();
  workspaces.set(root + '/first/.cargo/config.toml', bytes.encode('[net]\noffline=true'));
  assert.equal(await fromTools(), fromToolsKey, 'manifest directory is outside Cargo’s config search path');
  workspaces.set(root + '/tools/.cargo/config.toml', bytes.encode('[net]\noffline=true'));
  assert.notEqual(await fromTools(), fromToolsKey, 'a new terminal config changes the resolved dependency inputs');
});

async function loadBundledLibrary() {
  const { createReadStream } = await import('node:fs');
  const { Readable } = await import('node:stream');
  const { readStandardLibrary } = await import('../editor/runtime/rust/sysroot-archive.js');
  const archive = new URL('../editor/runtime/rust/sysroot.tar.gz', import.meta.url);
  return readStandardLibrary(Readable.toWeb(createReadStream(archive)).pipeThrough(new DecompressionStream('gzip')));
}

test('Rust source archive rejects incomplete and oversized streams', async () => {
  const { readStandardLibrary } = await import('../editor/runtime/rust/sysroot-archive.js');
  await assert.rejects(readStandardLibrary(new Blob(['truncated']).stream()), /incomplete/);
  let cancelled = false;
  const chunk = new Uint8Array(1024 * 1024);
  const oversized = new ReadableStream({
    pull(controller) { controller.enqueue(chunk); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readStandardLibrary(oversized), /exceeds its expected size/);
  assert.ok(cancelled);
});

test('concurrent Rust worktrees share code and immutable source bytes, and release them on exit', async t => {
  const stdlib = await loadBundledLibrary();
  const source = stdlib.files.get(SYSROOT + '/core/src/lib.rs');
  assert.match(new TextDecoder().decode(source), /pub mod fmt/);
  assert.ok(source.buffer instanceof SharedArrayBuffer);
  assert.equal(source.buffer, stdlib.files.get(SYSROOT + '/alloc/src/lib.rs').buffer);

  let loads = 0;
  const messages = [];
  const service = new BrowserRust({ list_browser_paths: async () => '[]' }, () => {
    const worker = new EventTarget();
    worker.terminate = () => {};
    worker.postMessage = message => {
      if (message.type === 'start') {
        messages.push(message);
        worker.dispatchEvent(new MessageEvent('message', { data: { type: 'ready' } }));
      }
    };
    return worker;
  }, undefined, async () => {
    loads++;
    if (loads === 1) throw Error('Download interrupted');
    return { wasmModule: await WebAssembly.compile(Uint8Array.of(0,97,115,109,1,0,0,0)), stdlib };
  });
  globalThis.crossOriginIsolated = true;
  t.after(() => { service.close(); delete globalThis.crossOriginIsolated; });
  async function open(name) {
    const { id } = await service.processOpen({ command: 'rust-analyzer', cwd: root + '/' + name });
    return { id, process: service.get(id) };
  }
  assert.equal(await (await open('retry')).process.ready, false);
  const [one, two] = await Promise.all([open('one'), open('two')]);
  assert.deepEqual(await Promise.all([one.process.ready, two.process.ready]), [true, true]);
  assert.equal(loads, 2);
  assert.notEqual(one.process.worker, two.process.worker);
  assert.equal(messages[0].wasmModule, messages[1].wasmModule);
  assert.equal(messages[0].stdlib, messages[1].stdlib);
  await service.processClose(one.id);
  assert.ok(service.runtime);
  await service.processClose(two.id);
  assert.equal(service.runtime, undefined);
});

test('rust-analyzer reports bounded native stderr on exit, including an unfinished line', async () => {
  const { RustServerLog } = await import('../editor/runtime/rust/server-log.js');
  const log = new RustServerLog();
  assert.equal(log.failure('exit 1'), 'exit 1');
  log.write(bytes.encode('old\nold\nold\nold\nold\n'));
  const detail = bytes.encode('error: unexpected notification • ' + 'x'.repeat(4000));
  for (const byte of detail) log.write(Uint8Array.of(byte));
  log.write(bytes.encode('\nthread caused non-unwinding '));
  log.write(bytes.encode('panic'));
  assert.equal(log.panicked, true);
  assert.match(log.failure('exit 1'), /unexpected notification •/);
  assert.ok(log.failure('exit 1').endsWith('thread caused non-unwinding panic'));
  assert.ok(log.failure('exit 1').length < 500);
});

test('the shipped rust-analyzer accepts project changes during its initialize handshake', { timeout: 20000 }, async t => {
  const { WorkerHost } = await import('./fixtures/zed-worker-host.mjs');
  const { readFile } = await import('node:fs/promises');
  const { gunzipSync } = await import('node:zlib');
  const runtime = new URL('../editor/runtime/rust/', import.meta.url);
  const unpack = async name => gunzipSync(await readFile(new URL(name, runtime)));
  const [wasmModule, stdlib] = await Promise.all([
    unpack('rust-analyzer.wasm.gz').then(data => WebAssembly.compile(data)),
    loadBundledLibrary(),
  ]);
  const worker = new WorkerHost(new URL('worker.js', runtime));
  t.after(() => worker.terminate());
  const lsp = message => worker.postMessage({ type: 'lsp', message: { jsonrpc: '2.0', ...message } });
  await new Promise((resolve, reject) => {
    worker.onerror = reject;
    worker.onmessage = ({ data }) => {
      if (data.type === 'failed') return reject(new Error(data.message));
      if (data.type === 'ready') {
        lsp({ method: 'initialize', id: 1, params: { processId: null, rootUri: 'file://' + root, capabilities: {} } });
      } else if (data.message?.id === 1 && data.message.result?.capabilities) {
        worker.postMessage({ type: 'file', path: root + '/second.rs', bytes: bytes.encode('fn second() {}') });
        lsp({ method: 'initialized', params: {} });
        lsp({ method: 'shutdown', id: 2, params: null });
      } else if (data.message?.id === 2 && data.message.result === null) {
        resolve();
      }
    };
    worker.postMessage({ type: 'start', root, files: [...fileMap({ 'first.rs': 'fn first() {}' })], wasmModule, stdlib });
  });
});

test('Clippy save checks combine initial Cargo features with current workspace settings', { timeout: 20000 }, async t => {
  const { WorkerHost } = await import('./fixtures/zed-worker-host.mjs');
  const { readFile } = await import('node:fs/promises');
  const { gunzipSync } = await import('node:zlib');
  const runtime = new URL('../editor/runtime/rust/', import.meta.url);
  const [wasmModule, stdlib] = await Promise.all([
    readFile(new URL('rust-analyzer.wasm.gz', runtime)).then(bytes => WebAssembly.compile(gunzipSync(bytes))),
    loadBundledLibrary(),
  ]);
  const worker = new WorkerHost(new URL('worker.js', runtime));
  t.after(() => worker.terminate());
  const file = root + '/src/lib.rs';
  const send = message => worker.postMessage({ type: 'lsp', message: { jsonrpc: '2.0', ...message } });
  const save = () => send({ method: 'textDocument/didSave', params: { textDocument: { uri: 'file://' + file } } });
  const configure = settings => send({ method: 'workspace/didChangeConfiguration', params: { settings } });
  const checks = [];
  await new Promise((resolve, reject) => {
    worker.onerror = reject;
    worker.onmessage = ({ data }) => {
      if (data.type === 'failed') return reject(new Error(data.message));
      if (data.type === 'ready') {
        send({ id: 1, method: 'initialize', params: { processId: null, rootUri: 'file://' + root, capabilities: {},
          initializationOptions: { cargo: { features: ['fast'], allTargets: false }, check: { command: 'clippy' } },
        } });
      } else if (data.message?.id === 1 && data.message.result?.capabilities) {
        send({ method: 'initialized', params: {} });
        configure({ check: { workspace: false, features: 'all', extraArgs: ['--', '-D', 'warnings'] } });
        save();
        configure({ checkOnSave: false });
        save();
        configure({});
        save();
        send({ method: 'shutdown', id: 2, params: null });
      } else if (data.type === 'clippy-on-save') {
        checks.push([data.path, data.args]);
      } else if (data.message?.id === 2 && data.message.result === null) {
        resolve();
      }
    };
    worker.postMessage({ type: 'start', root, files: [...fileMap({ 'src/lib.rs': '' })], wasmModule, stdlib });
  });
  assert.deepEqual(checks, [
    [file, ['--all-features', '--', '-D', 'warnings']],
    [file, ['--workspace', '--features', 'fast']],
  ]);
});

test('concurrent Rust diagnostics and navigation resolve the edited buffer after startup', { timeout: 20000 }, async t => {
  const { WorkerHost } = await import('./fixtures/zed-worker-host.mjs');
  const { readFile } = await import('node:fs/promises');
  const { gunzipSync } = await import('node:zlib');
  const runtime = new URL('../editor/runtime/rust/', import.meta.url);
  const [wasmModule, stdlib] = await Promise.all([
    readFile(new URL('rust-analyzer.wasm.gz', runtime)).then(data => WebAssembly.compile(gunzipSync(data))),
    loadBundledLibrary(),
  ]);
  const worker = new WorkerHost(new URL('worker.js', runtime));
  t.after(() => worker.terminate());
  const manifest = '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"';
  const initial = 'fn main() { let _ = std::mem::size_of::<u32>(); }';
  const edited = 'fn main() { let _ = std::cmp::min(2, 3); }';
  const uri = 'file://' + root + '/src/main.rs';
  const document = { uri };
  const send = message => worker.postMessage({ type: 'lsp', message: { jsonrpc: '2.0', ...message } });
  await new Promise((resolve, reject) => {
    let queried = false;
    let foundDefinition = false;
    let receivedDiagnostics = false;
    worker.onerror = reject;
    worker.onmessage = ({ data }) => {
      const m = data.message;
      if (data.type === 'failed') return reject(new Error(m));
      if (data.type === 'ready') {
        send({ id: 1, method: 'initialize', params: { processId: null, rootUri: 'file://' + root,
          capabilities: { experimental: { serverStatusNotification: true } } } });
      } else if (m?.id === 1 && m.result?.capabilities) {
        send({ method: 'initialized', params: {} });
        send({ method: 'textDocument/didOpen', params: { textDocument: { uri, version: 1, languageId: 'rust', text: initial } } });
      } else if (m?.method === 'experimental/serverStatus' && m.params.quiescent && !queried) {
        queried = true;
        send({ method: 'textDocument/didChange', params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: edited }] } });
        const position = { line: 0, character: edited.indexOf('min') + 1 };
        send({ id: 2, method: 'textDocument/diagnostic', params: { textDocument: document } });
        send({ id: 3, method: 'textDocument/documentHighlight', params: { textDocument: document, position } });
        send({ id: 4, method: 'textDocument/definition', params: { textDocument: document, position } });
      } else if (m?.method && m.id !== undefined) {
        send({ id: m.id, result: null });
      } else if (m?.id === 2 || m?.id === 4) {
        if (m.error) return reject(new Error(m.error.message));
        if (m.id === 4) {
          const locations = Array.isArray(m.result) ? m.result : [m.result];
          if (!locations.some(l => (l?.targetUri ?? l?.uri)?.endsWith('/core/src/cmp.rs'))) {
            return reject(new Error('Go to Definition missed the edited call: ' + JSON.stringify(m.result)));
          }
          foundDefinition = true;
        } else {
          if (m.result?.kind !== 'full') return reject(new Error('Missing Rust diagnostic report.'));
          receivedDiagnostics = true;
        }
        if (foundDefinition && receivedDiagnostics) resolve();
      }
    };
    worker.postMessage({ type: 'start', root, files: [...fileMap({ 'Cargo.toml': manifest, 'src/main.rs': initial })], wasmModule, stdlib });
  });
});
