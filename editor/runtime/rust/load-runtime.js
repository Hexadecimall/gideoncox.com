import { versionedAssetResponse } from '/assets/js/zed/wasm-cache.js?v=5';
import { ARCHIVE_VERSION, readStandardLibrary } from './sysroot-archive.js';

const CACHE = 'zed-rust-language-server-v1';
const analyzer = 'edf9c32a80fc572989dcca9c5c102f2fce17d3bf27d3d223ecc7a4e7ee4e6e6b';

async function load(name, version, consume) {
  const asset = await versionedAssetResponse('/editor/runtime/rust/' + name, version, CACHE, {
    gzip: true, cacheBeforeCompile: true,
  });
  try {
    if (!asset.response.ok) throw new Error('Could not download ' + name + '.');
    return await consume(asset.body());
  } catch (error) {
    await asset.discard();
    throw error;
  }
}

self.onmessage = async () => {
  try {
    const wasmModule = await load('rust-analyzer.wasm', analyzer, body => WebAssembly.compileStreaming(
      new Response(body, { headers: { 'Content-Type': 'application/wasm' } }),
    ));
    const stdlib = await load('sysroot.tar', ARCHIVE_VERSION, readStandardLibrary);
    self.postMessage({ wasmModule, stdlib });
  } catch (error) {
    self.postMessage({ error: error.message || String(error) });
  }
};
