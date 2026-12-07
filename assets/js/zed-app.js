import { prepareEditorIsolation } from './zed/isolation.js?v=2';
import { editorWasmResponse } from './zed/wasm-cache.js?v=4';

const loading = document.querySelector('#loading');
const progress = document.querySelector('#startup-progress');
const build = 'da6453b2b66c';
const gzip = true;
const ios = /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function fitVisualViewport() {
  const viewport = window.visualViewport;
  if (window.top !== window || !viewport) return;

  function resize() {
    if (viewport.scale === 1 && viewport.height > 0) {
      document.documentElement.style.setProperty('--editor-height', `${Math.round(viewport.height)}px`);
      document.documentElement.style.setProperty('--editor-top', `${Math.round(viewport.offsetTop)}px`);
    }
  }

  viewport.addEventListener('resize', resize);
  viewport.addEventListener('scroll', resize);
  resize();
}

async function downloadWasm() {
  const download = await editorWasmResponse(build, { gzip, cacheBeforeCompile: ios });
  const { response } = download;
  if (!response.ok) throw new Error(`Download failed (${response.status})`);
  const saved = download.save();
  try {
    let length = 0;
    const body = download.body(bytes => {
      length += bytes;
      progress.textContent = ios ? 'Compiling Zed…' : `Loading Zed · ${(length / 1048576).toFixed(1)} MB`;
    });
    let module;
    if (!body || !WebAssembly.compileStreaming) {
      module = await WebAssembly.compile(await new Response(body).arrayBuffer());
    } else {
      module = await WebAssembly.compileStreaming(
        new Response(body, { headers: { 'Content-Type': 'application/wasm' } }),
      );
    }
    return module;
  } catch (error) {
    await saved;
    await download.discard();
    throw error;
  }
}

async function prepareRuntime(notifyDatabase) {
  // Pull any account-synced Zed settings before workspace_store opens IndexedDB.
  try {
    const { siteAccount } = await import('./account-sync.mjs?v=account-1');
    await Promise.race([siteAccount?.ready, new Promise(resolve => setTimeout(resolve, 1500))]);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && siteAccount?.authenticated) {
        siteAccount.push('zed');
        void siteAccount.flush();
      }
    });
    window.addEventListener('pagehide', () => {
      if (siteAccount?.authenticated) {
        siteAccount.push('zed');
        void siteAccount.flush();
      }
    });
  } catch { /* Offline or disabled accounts keep Zed starting normally. */ }
  const [zed, { prepareEditorServices }] = await Promise.all([
    import(`/assets/vendor/zed/pkg/zed_browser_probe.js?v=${build}`),
    import('./zed/startup-services.js?v=gh-native-1'),
  ]);
  await prepareEditorServices(zed, notifyDatabase);
  return zed;
}

async function start() {
  if (await prepareEditorIsolation().catch(() => false)) return;
  fitVisualViewport();
  let databaseNotice;
  let readyZed;
  const notifyDatabase = message => {
    if (readyZed) readyZed.show_database_notice(message);
    else databaseNotice = message;
  };
  // On iOS, disk snapshots and Wasm compilation share the WebContent process.
  // Restore browser services after compiling so their peak allocations do not overlap.
  const [wasm, zed] = ios
    ? [await downloadWasm(), await prepareRuntime(notifyDatabase)]
    : await Promise.all([downloadWasm(), prepareRuntime(notifyDatabase)]);
  progress.textContent = 'Starting Zed…';
  await zed.default({ module_or_path: wasm });
  const deadline = performance.now() + 30000;
  while (!zed.workspace_ready()) {
    if (performance.now() >= deadline) throw new Error('The workspace did not finish starting.');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  readyZed = zed;
  globalThis.zedGitHub?.syncAuthToZed?.();
  loading.hidden = true;
  if (databaseNotice) zed.show_database_notice(databaseNotice);
  window.addEventListener('beforeunload', event => {
    if (zed.workspace_has_dirty_buffers() || globalThis.zedDatabase?.writing) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
}
start().catch(error => {
  progress.hidden = true;
  document.querySelector('#startup-error').textContent = `Zed could not start. ${error?.message || error}`;
  const retry = document.querySelector('#startup-retry');
  retry.addEventListener('click', () => location.reload());
  retry.hidden = false;
});
