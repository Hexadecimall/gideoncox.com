import { ClangHeaders } from './clang-headers.js';
import { CLANGD_VERSION } from '../../../editor/runtime/clangd/sdk-paths.js';
import { BrowserLanguageServer } from './browser-language-server.js?v=format-rules-1';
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
  const asset = await versionedAssetResponse('/editor/runtime/clangd/clangd.wasm', CLANGD_VERSION,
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
    makeWorker = () => new Worker('/editor/runtime/clangd/worker.js?v=format-rules-1', { type: 'module' }),
    compile = compileClangd,
  ) {
    let compiled;
    super(zed, {
      command: 'clangd', makeWorker, initializeOptions: { fallbackFlags: flags },
      formatConfigFiles: ['.clang-format', '_clang-format'],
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
    this.sdkFiles = new ClangHeaders((operation, path) => this.queryHeader(operation, path));
  }

  async processOpen(options) {
    const handle = await super.processOpen(options);
    const server = this.get(handle.id);
    server.ready.then(ready => {
      if (ready && server.exitCode === null) server.headerRequests = new AbortController();
    });
    server.onExit = () => server.headerRequests?.abort();
    return handle;
  }

  async queryHeader(operation, path) {
    // Workspace restoration can probe an SDK directory before Zed exposes its
    // project files. A starting worker needs those same files for its snapshot.
    const server = [...this.running.values()].find(server => server.exitCode === null && server.headerRequests);
    if (!server) return null;
    const { port1, port2 } = new MessageChannel();
    const { signal } = server.headerRequests;
    let stopped;
    return new Promise((resolve, reject) => {
      stopped = () => resolve(null);
      signal.addEventListener('abort', stopped, { once: true });
      port1.onmessage = ({ data }) => resolve(data);
      port1.onmessageerror = () => reject(new Error('Could not read the Clang SDK header.'));
      server.worker.postMessage({ type: 'sdk-file', operation, path, port: port2 }, [port2]);
    }).finally(() => {
      signal.removeEventListener('abort', stopped);
      port1.close();
    });
  }
}
