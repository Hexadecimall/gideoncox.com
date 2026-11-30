import assert from 'node:assert/strict';
import test from 'node:test';
import { browserRustProject, SYSROOT } from '../editor/runtime/rust/project.js';
import { BrowserRust } from '../assets/js/zed/browser-rust.js';

const root = '/home/web';
const bytes = new TextEncoder();
const fileMap = entries => new Map(Object.entries(entries).map(([name, text]) => [root + '/' + name, bytes.encode(text)]));

test('Rust accepts explicit rust-project.json and supplies a local sysroot', () => {
  const crates = [{ root_module: 'code.rs', edition: '2021', deps: [] }];
  const files = fileMap({ 'rust-project.json': JSON.stringify({ crates }), 'code.rs': '' });
  assert.deepEqual(browserRustProject(files, root), { sysroot_src: SYSROOT, crates });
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
  assert.deepEqual(messages[0], [{ type: 'build-output', packages: [
    { ...output, manifest: root + '/app/Cargo.toml', root },
  ] }]);
  assert.deepEqual(messages[1], []);
  service.publishBuild(root, { manifests: [output.manifest], packages: [] });
  await Promise.resolve();
  assert.deepEqual(messages[0].at(-1), { type: 'build-output', packages: [] });
  assert.deepEqual(messages[1], []);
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
