// Add isolation headers for WebAssembly threads and retain the static editor files used on this device.
const FILE_CACHE = 'zed-editor-runtime-v1';
const runtimeFiles = [
  /^\/assets\/js\/(?:zed|terminal)\/[\w-]+\.js$/,
  /^\/assets\/(?:css|js)\/zed-(?:app|page)\.(?:css|js)$/,
  /^\/assets\/vendor\/zed\/pkg\/(?:zed_browser_probe|snippets\/[\w-]+\/inline\d+)\.js$/,
  /^\/assets\/vendor\/zed\/pkg\/snippets\/fs-[0-9a-f]+\/src\/workspace_store\.js$/,
  /^\/assets\/wasm\/(?:ark-core|terminal)\.wasm$/,
  /^\/editor\/runtime\/[\w./-]+\.(?:js|mjs)$/,
  /^\/lma\/runtime\/[\w.-]+\.(?:js|mjs)$/,
];

self.addEventListener('install', () => self.skipWaiting());

function isVersionedLanguageAsset(url) {
  if (/^\/assets\/vendor\/ruff\/0\.17\.6-(?:project|range)-1\/ruff_wasm(?:\.js|_bg\.wasm)$/.test(url.pathname)) {
    return !url.search;
  }
  return (url.pathname === '/assets/vendor/pyright/pyright.worker.js'
    || url.pathname === '/assets/vendor/pyright/typeshed-stdlib.json'
    || url.pathname === '/assets/vendor/ruff/ruff_wasm.js'
    || url.pathname === '/assets/vendor/ruff/ruff_wasm_bg.wasm') && /^\?v=[\w.-]+$/.test(url.search);
}

function offlineKey(request, url) {
  if (request.headers.has('authorization') || request.headers.has('range')) return;
  if (request.mode === 'navigate' && (url.pathname === '/editor/' || url.pathname === '/editor/app/')) {
    // Both entry points are static documents. The isolation retry changes only the query.
    return url.origin + url.pathname;
  }
  if ([...url.searchParams.keys()].some(key => key !== 'v')) return;
  const path = url.pathname;
  if (path === '/editor/runtime/compiler/manifest.json' || path === '/editor/runtime/git/manifest.json'
    || isVersionedLanguageAsset(url) || runtimeFiles.some(pattern => pattern.test(path))) {
    return request.url;
  }
}

async function storeFile(key, response) {
  try {
    const cache = await caches.open(FILE_CACHE);
    await cache.put(key, response);
  } catch { /* Online editing still works when browser storage is unavailable. */ }
}

async function offlineResponse(key, url, navigating) {
  if (!key) return;
  try {
    const cache = await caches.open(FILE_CACHE);
    const cached = await cache.match(key);
    if (cached) return withIsolation(cached);
    // A direct or mobile visit can warm the workspace without caching its wrapper.
    if (navigating && url.pathname === '/editor/') {
      const workspace = new URL('/editor/app/', url);
      if (await cache.match(workspace.href)) return Response.redirect(workspace.href);
    }
  } catch { /* Preserve the original network error if storage is unavailable. */ }
}

async function editorResponse(event) {
  const request = event.request;
  const url = new URL(request.url);
  const navigating = request.mode === 'navigate';
  const key = offlineKey(request, url);
  if (key && isVersionedLanguageAsset(url)) {
    const cached = await offlineResponse(key, url, false);
    if (cached) return cached;
  }
  let response;
  try {
    response = await fetch(request, navigating ? { cache: 'no-cache' } : undefined);
  } catch (error) {
    const cached = await offlineResponse(key, url, navigating);
    if (cached) return cached;
    throw error;
  }
  if (key && !navigating && [502, 503, 504].includes(response.status)) {
    // A single missing module prevents the language worker from starting.
    const cached = await offlineResponse(key, url, false);
    if (cached) return cached;
    if (!response.headers.has('Retry-After')) {
      try { response = await fetch(request, { cache: 'reload' }); }
      catch { /* Return the original HTTP response when the retry goes offline. */ }
    }
  }
  if (key && response.status === 200 && !response.redirected && !/\b(?:no-store|private)\b/i.test(response.headers.get('cache-control') ?? '')) {
    event.waitUntil(storeFile(key, response.clone()));
  }
  return withIsolation(response);
}

function withIsolation(response) {
  if (!response.status || response.redirected) return response;
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  // WebKit can expose an empty stream even for statuses that forbid a body.
  const body = [204, 205, 304].includes(response.status) ? null : response.body;
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

self.addEventListener('fetch', event => {
  if (new URL(event.request.url).origin === self.location.origin && event.request.method === 'GET') {
    event.respondWith(editorResponse(event));
  }
});
