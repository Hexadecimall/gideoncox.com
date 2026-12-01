import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import test from 'node:test';
import { saveCargoPackage } from '../assets/js/zed/cargo-package-files.js';
import { createCargoPackage } from '../editor/runtime/compiler/cargo-package.js';
import { WorkerHost } from './fixtures/zed-worker-host.mjs';

test('WASI Cargo creates workspace members, preserves source, and rolls back failed writes', async t => {
  const work = mkdtempSync(join(tmpdir(), 'zed-cargo-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const scope = new EventTarget();
  const assets = new Set();
  t.mock.method(globalThis, 'fetch', async url => {
    const asset = new URL(url);
    asset.search = '';
    assets.add(asset.pathname.split('/').pop());
    return new Response(readFileSync(asset));
  });
  const globals = { Worker: WorkerHost, addEventListener: scope.addEventListener.bind(scope),
    removeEventListener: scope.removeEventListener.bind(scope) };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  }

  const root = '/home/web';
  let cwd = root;
  let rejectWrite;
  function fs(op, path, arg, flag) {
    assert.ok(path === root || path.startsWith(root + '/'));
    const local = join(work, path.slice(root.length));
    switch (op) {
      case 'cargo-package': return saveCargoPackage(fs, arg, () => false);
      case 'list': return readdirSync(local, { withFileTypes: true }).flatMap(entry =>
        [path + '/' + entry.name, entry.isDirectory() ? 'd' : 'f']);
      case 'metadata': return existsSync(local) ? [statSync(local).isDirectory() ? 'd' : 'f', String(statSync(local).size)] : [];
      case 'read': return [readFileSync(local, 'utf8')];
      case 'mkdir': return mkdirSync(local);
      case 'write':
        if (path === rejectWrite) throw new Error('File has unsaved changes');
        return writeFileSync(local, arg);
      case 'remove': return flag === '1' ? rmdirSync(local) : unlinkSync(local);
      default: throw new Error(op);
    }
  }
  function run(action, ...programArgs) {
    return createCargoPackage({ action, programArgs }, root, path => posix.resolve(cwd, path), fs, () => false);
  }

  const workspace = join(work, 'Cargo.toml');
  writeFileSync(workspace, '[workspace]\nmembers = []\nresolver = "2"\n');
  assert.equal((await run('new', '--lib', 'tools/widget')).code, 0);
  assert.match(readFileSync(join(work, 'tools/widget/Cargo.toml'), 'utf8'), /edition = "2021"/);
  assert.ok(existsSync(join(work, 'tools/widget/src/lib.rs')));
  assert.match(readFileSync(workspace, 'utf8'), /"tools\/widget"/);
  assert.equal((await run('new', 'tools/widget')).code, 101);

  cwd += '/app';
  mkdirSync(join(work, 'app'));
  mkdirSync(join(work, 'app/.cargo'));
  writeFileSync(join(work, 'app/.cargo/config.toml'), '[env');
  const invalid = await run('new', 'broken');
  assert.equal(invalid.code, 101, invalid.text);
  assert.match(invalid.text, /config.toml/);
  assert.equal(existsSync(join(work, 'app/broken')), false);
  writeFileSync(join(work, 'app/.cargo/config.toml'), '[net]\noffline=true\n');
  const source = 'fn main() {}\n';
  writeFileSync(join(work, 'app/main.rs'), source);
  assert.equal((await run('init', '--name=custom', '--edition=2018')).code, 0);
  assert.match(readFileSync(join(work, 'app/Cargo.toml'), 'utf8'), /edition = "2018"/);
  assert.equal(readFileSync(join(work, 'app/main.rs'), 'utf8'), source);

  cwd = root;
  const before = readFileSync(workspace, 'utf8');
  rejectWrite = root + '/Cargo.toml';
  await assert.rejects(run('new', 'unfinished'), /unsaved changes/);
  assert.equal(existsSync(join(work, 'unfinished')), false);
  assert.equal(readFileSync(workspace, 'utf8'), before);
  assert.deepEqual(assets, new Set(['manifest.json', 'cargo.wasm.gz']));
});

test('closing a terminal rolls back an unfinished Cargo edit and keeps concurrent typing', async () => {
  const files = new Map();
  let closed = false;
  async function fs(op, path, text) {
    switch (op) {
      case 'metadata': return files.has(path) ? ['f'] : [];
      case 'read': return [files.get(path)];
      case 'remove': return files.delete(path);
      case 'write':
        files.set(path, text);
        if (path === 'lib.rs') {
          files.set('main.rs', 'edited in the meantime');
          closed = true;
        }
        break;
      default: assert.fail(op);
    }
  }
  const edits = ['main.rs', 'lib.rs', 'Cargo.toml'].map(path => ({ path, text: 'generated' }));
  await assert.rejects(saveCargoPackage(fs, edits, () => closed), /interrupted/);
  assert.deepEqual([...files], [['main.rs', 'edited in the meantime']]);
});
