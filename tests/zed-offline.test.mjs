import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../editor/isolation-worker.js', import.meta.url), 'utf8');
const origin = 'https://editor.example';
const modulePath = '/editor/runtime/compiler/worker.js?v=1';

function worker() {
  const listeners = new Map();
  const files = new Map();
  const network = { response: new Response('first version') };
  const cache = {
    async put(key, response) { files.set(key, response); },
    async match(key) { return files.get(key)?.clone(); },
  };
  runInNewContext(source, {
    self: { location: new URL(origin), addEventListener: (type, handler) => listeners.set(type, handler) },
    URL, Headers, Response,
    caches: { open: async () => cache },
    async fetch() {
      if (!network.response) throw new TypeError('offline');
      return network.response.clone();
    },
  });

  async function request(path, { headers, mode = 'cors' } = {}) {
    let result;
    const writes = [];
    listeners.get('fetch')({
      request: { url: new URL(path, origin).href, method: 'GET', headers: new Headers(headers), mode },
      respondWith(promise) { result = promise; },
      waitUntil(promise) { writes.push(promise); },
    });
    const response = await result;
    await Promise.all(writes);
    return response;
  }
  return { request, network, files };
}

test('offline workers use their exact module version and retain isolation headers', async () => {
  const { request, network } = worker();
  await request(modulePath);
  network.response = new Response('updated');
  assert.equal(await (await request(modulePath)).text(), 'updated');
  network.response = undefined;
  const cached = await request(modulePath);
  assert.equal(await cached.text(), 'updated');
  assert.equal(cached.headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');
  assert.equal(cached.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
  await assert.rejects(request(modulePath.replace('v=1', 'v=2')), /offline/);
  network.response = new Response('removed', { status: 404 });
  assert.equal((await request(modulePath)).status, 404);
});

test('the browser Git manifest survives an offline reload', async () => {
  const { request, network } = worker();
  const manifest = '/editor/runtime/git/manifest.json';
  await request(manifest);
  network.response = undefined;
  assert.equal(await (await request(manifest)).text(), 'first version');
});

test('the editor bookmark opens a warmed workspace offline after a direct visit', async () => {
  const { request, network } = worker();
  const nav = { mode: 'navigate' };
  await request('/editor/app/?_zed_isolation=1', nav);
  network.response = undefined;
  const redirect = await request('/editor/', nav);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), origin + '/editor/app/');
  assert.equal(await (await request('/editor/app/', nav)).text(), 'first version');
});

test('public runtime cache excludes credentials, partial responses and toolchain archives', async () => {
  const { request, network, files } = worker();
  await request(modulePath, { headers: { Authorization: 'test' } });
  await request(modulePath, { headers: { Range: 'bytes=0-3' } });
  await request('/editor/runtime/compiler/rustc.wasm.gz');
  await request(modulePath + '&private=1');
  assert.equal(await request('https://elsewhere.example' + modulePath), undefined);
  for (const directive of ['no-store', 'private']) {
    network.response = new Response('private', { headers: { 'cache-control': directive } });
    await request(modulePath);
  }
  assert.equal(files.size, 0);
});

test('bodyless statuses keep isolation headers when WebKit supplies an empty stream', async () => {
  const { request, network } = worker();
  for (const status of [204, 205, 304]) {
    network.response = {
      clone: () => ({ status, headers: new Headers(), body: new ReadableStream() }),
    };
    const response = await request('/editor/status');
    assert.equal(response.status, status);
    assert.equal(response.body, null);
    assert.equal(response.headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');
  }
});
