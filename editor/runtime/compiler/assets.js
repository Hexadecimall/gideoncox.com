import { readTar } from '../tar.js';
import { compilerManifest } from './manifest.js';

const CACHE = 'zed-compiler-assets-v1';

async function assetUrl(name) {
  const hash = (await compilerManifest())[name];
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Missing compiler asset ${name}.`);
  return new URL(`./${name}?v=${hash}`, import.meta.url);
}

async function asset(url, consume) {
  const cache = await globalThis.caches?.open(CACHE).catch(() => undefined);
  const hit = await cache?.match(url).catch(() => undefined);
  const response = hit ?? await fetch(url);
  if (!response.ok || !response.body) throw new Error(`Could not load ${url.pathname.split('/').pop()} (${response.status}).`);
  const save = hit || !cache ? undefined : cache.put(url, response.clone()).catch(() => {});
  try {
    const result = await consume(response.body.pipeThrough(new DecompressionStream('gzip')));
    if (save) {
      await save;
      const older = await cache.keys().catch(() => []);
      await Promise.all(older.filter(request => {
        const old = new URL(request.url);
        return old.pathname === url.pathname && old.search !== url.search;
      }).map(request => cache.delete(request).catch(() => {})));
    }
    return result;
  } catch (error) {
    await save;
    await cache?.delete(url).catch(() => {});
    throw error;
  }
}

export async function loadBytes(name) {
  return loadVersionedBytes(await assetUrl(name));
}

export function loadVersionedBytes(url) {
  return asset(url, async stream => new Uint8Array(await new Response(stream).arrayBuffer()));
}

export async function loadModule(name) {
  return loadVersionedModule(await assetUrl(name));
}

export function loadVersionedModule(url) {
  return asset(url, stream => WebAssembly.compileStreaming(new Response(stream, {
    headers: { 'Content-Type': 'application/wasm' },
  })));
}

export async function loadArchive(name) {
  return asset(await assetUrl(name), async stream => {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    return readTar(bytes, `compiler archive ${name}`);
  });
}
