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
  const network = { response: new Response('first version'), queue: [], requests: [] };
  const cache = {
    async put(key, response) { files.set(key, response); },
    async match(key) { return files.get(key)?.clone(); },
  };
  runInNewContext(source, {
    self: { location: new URL(origin), addEventListener: (type, handler) => listeners.set(type, handler) },
    URL, Headers, Response,
    caches: { open: async () => cache },
    async fetch(request, options) {
      network.requests.push({ url: request.url, cache: options?.cache });
      const response = network.queue.length ? network.queue.shift() : network.response;
      if (!response) throw new TypeError('offline');
      return response.clone();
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

test('the versioned workspace filesystem module is available on an offline reload', async () => {
  const path = '/assets/vendor/zed/pkg/snippets/fs-1234/src/workspace_store.js';
  const { request, network } = worker();
  await request(path + '?v=abc');
  network.response = undefined;
  assert.equal(await (await request(path + '?v=abc')).text(), 'first version');
  await assert.rejects(request(path + '?v=def'), /offline/);
});

test('a temporary outage retries a cold runtime module and reuses a cached version', async () => {
  const { request, network } = worker();
  const outage = new Response('temporarily unavailable', { status: 503 });
  network.queue.push(outage, new Response('worker code'));
  assert.equal(await (await request(modulePath)).text(), 'worker code');
  assert.equal(network.requests.length, 2);
  assert.equal(network.requests[1].cache, 'reload');
  network.response = outage;
  assert.equal(await (await request(modulePath)).text(), 'worker code');
  assert.equal(network.requests.length, 3);
  assert.equal((await request(modulePath.replace('v=1', 'v=2'))).status, 503);
  assert.equal(network.requests.length, 5);
  network.response = new Response('wait', { status: 503, headers: { 'Retry-After': '60' } });
  assert.equal((await request(modulePath.replace('v=1', 'v=3'))).status, 503);
  assert.equal(network.requests.length, 6);
});

test('Pyright reuses the installed worker and stubs only for their exact version', async () => {
  const { request, network } = worker();
  for (const file of ['pyright.worker.js', 'typeshed-stdlib.json']) {
    const path = '/assets/vendor/pyright/' + file;
    network.response = new Response('installed');
    await request(path + '?v=1.1.299');
    const calls = network.requests.length;
    network.response = undefined;
    const hit = await request(path + '?v=1.1.299');
    assert.equal(await hit.text(), 'installed');
    assert.equal(hit.headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');
    assert.equal(network.requests.length, calls);
    await assert.rejects(request(path + '?v=1.1.300'), /offline/);
    await assert.rejects(request(path + '?v=1.1.299', { headers: { Authorization: 'test' } }), /offline/);
  }
});

test('Ruff can format selections offline after the versioned worker loads once', async () => {
  const { request, network } = worker();
  for (const file of ['ruff_wasm.js', 'ruff_wasm_bg.wasm']) {
    const path = '/assets/vendor/ruff/0.17.6-range-1/' + file;
    network.response = new Response(file);
    await request(path);
    network.response = undefined;
    assert.equal(await (await request(path)).text(), file);
    await assert.rejects(request(path.replace('range-1', 'range-2')), /offline/);
  }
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
