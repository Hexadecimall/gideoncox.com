import { versionedAssetResponse } from '/assets/js/zed/wasm-cache.js?v=5';
import { LIBRARY_VERSION, unpackStandardLibrary } from './standard-library.js';

const CACHE = 'zed-rust-language-server-v1';
const analyzer = 'b47ca9acc723f7ab2acbea4a25b662afaf0827e915f0ef1b32530fb66aec23c3';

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
    const stdlib = await load('sysroot.json', LIBRARY_VERSION, async body =>
      unpackStandardLibrary(await new Response(body).arrayBuffer()));
    self.postMessage({ wasmModule, stdlib });
  } catch (error) {
    self.postMessage({ error: error.message || String(error) });
  }
};
