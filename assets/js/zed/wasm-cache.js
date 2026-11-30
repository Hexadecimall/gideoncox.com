const CACHE_NAME = 'zed-editor-wasm-v1';
const WASM_PATH = '/assets/vendor/zed/pkg/zed_browser_probe_bg.wasm';

export function editorWasmResponse(build, options) {
  return versionedAssetResponse(WASM_PATH, build, CACHE_NAME, options);
}

export async function versionedAssetResponse(path, build, cacheName, {
  gzip = false, cacheBeforeCompile = false, cacheStorage = globalThis.caches, request = fetch,
} = {}) {
  const url = `${path}${gzip ? '.gz' : ''}?v=${build}`;
  const cache = await cacheStorage?.open(cacheName).catch(() => undefined);
  const match = () => cache?.match(url).catch(() => undefined);
  const hit = await match();
  let response = hit ?? await request(url, { cache: 'no-cache' });

  async function pruneOldBuilds() {
    // Keep the current and previous versions for tabs still on an older release.
    const previous = (await cache.keys()).filter(request => {
      const cached = new URL(request.url);
      const sameAsset = cached.pathname === path || cached.pathname === `${path}.gz`;
      return sameAsset && cached.pathname + cached.search !== url;
    });
    await Promise.all(previous.slice(0, -1).map(request => cache.delete(request)));
  }

  if (cacheBeforeCompile && cache && !hit && response.status === 200) {
    // Hand the compressed stream to storage before compiling. Cloning it can
    // queue a second copy of the download while the Wasm compiler is busy.
    const saved = await cache.put(url, response).then(() => true, () => false);
    if (saved) {
      await pruneOldBuilds().catch(() => {});
      response = await match() ?? await request(url, { cache: 'force-cache' });
    } else if (response.bodyUsed) {
      response = await request(url, { cache: 'force-cache' });
    }
  }

  return {
    response,
    body(onBytes) {
      let stream = response.body;
      if (!stream) return null;
      if (onBytes && typeof TransformStream === 'function') {
        stream = stream.pipeThrough(new TransformStream({
          transform(chunk, controller) {
            onBytes(chunk.byteLength);
            controller.enqueue(chunk);
          },
        }));
      }
      return gzip ? stream.pipeThrough(new DecompressionStream('gzip')) : stream;
    },
    async discard() { await cache?.delete(url).catch(() => {}); },
    save() {
      if (cacheBeforeCompile || !cache || hit || response.status !== 200) return Promise.resolve();
      return cache.put(url, response.clone()).then(pruneOldBuilds).catch(() => {});
    },
  };
}
