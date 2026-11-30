import { BrowserLanguageServer } from './browser-language-server.js?v=project-snapshot-2';
import { versionedAssetResponse } from './wasm-cache.js?v=5';
import { BUILD_CONFIG } from '../../../editor/runtime/compiler/build-settings.js?v=2';

const configFiles = new Set(['.clangd', '.clang-format', '_clang-format', 'compile_commands.json', 'compile_flags.txt']);
const flags = [
  '--target=wasm32-wasi',
  '-isystem/usr/include/c++/v1',
  '-isystem/usr/include/wasm32-wasi/c++/v1',
  '-isystem/usr/include',
  '-isystem/usr/include/wasm32-wasi',
];

async function compileClangd() {
  const version = 'bd2be1eee5604a6ea2097136cb118479e978076ead7866421ad0b3340530d34c';
  const asset = await versionedAssetResponse('/editor/runtime/clangd/clangd.wasm', version,
    'zed-clangd-v1', { gzip: true, cacheBeforeCompile: true });
  if (!asset.response.ok) throw new Error(`Could not download clangd (HTTP ${asset.response.status}).`);
  try {
    return await WebAssembly.compileStreaming(new Response(asset.body(), {
      headers: { 'Content-Type': 'application/wasm' },
    }));
  } catch (error) {
    await asset.discard();
    throw error;
  }
}

export class BrowserClangd extends BrowserLanguageServer {
  constructor(
    zed,
    makeWorker = () => new Worker('/editor/runtime/clangd/worker.js?v=21.1.0-6', { type: 'module' }),
    compile = compileClangd,
  ) {
    let compiled;
    super(zed, {
      command: 'clangd', makeWorker, initializeOptions: { fallbackFlags: flags },
      async prepareRuntime() {
        // Reuse compiled code, while each project owns its memory and filesystem.
        compiled ??= compile().catch(error => {
          compiled = undefined;
          throw error;
        });
        return { module: await compiled };
      },
      includePath(path) {
        const name = path.slice(path.lastIndexOf('/') + 1);
        return path.endsWith(`/${BUILD_CONFIG}`) || configFiles.has(name.toLowerCase()) || !name.includes('.')
          || /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inl|inc|ipp|tpp|ixx|cppm|m|mm)$/i.test(name);
      },
    });
  }
}
