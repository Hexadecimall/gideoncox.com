import { installFileDialogs } from './dialogs.js?v=device-file-1';
import { installNativeTerminal } from './native-terminal.js?v=cargo-rustc-1';
import { installNativeHost } from './native-host.js?v=git-ignore-dirs-1';
import { BrowserPython } from './browser-python.js?v=pyright-actions-1';
import { BrowserClangd } from './browser-clangd.js?v=live-flags-1';
import { BrowserRust } from './browser-rust.js?v=related-1';
import { BrowserRunBridge } from './browser-run.js?v=cargo-rustc-1';
import { BrowserGit } from './browser-git.js?v=git-index-batch-1';
import { openBrowserDatabase } from './browser-database.js?v=history-1';
import { installGitHubBridge } from './github-bridge.js?v=gh-native-2';
import { installBrowserAuth } from './browser-auth.js?v=zed-oauth-1';

async function prepareDatabase(notify) {
  try {
    globalThis.zedDatabase = await openBrowserDatabase(notify);
  } catch (error) {
    console.warn('Could not open Zed database storage.', error);
    notify('Zed could not open browser storage for its history.');
  }
}

async function prepareLma(zed) {
  try {
    // The standalone LMA tool owns this runtime. The editor-scoped worker entry
    // keeps the worker inside the editor's cross-origin isolation.
    const { BrowserLma } = await import('/lma/runtime/client.js?v=lma-shared-1');
    if (typeof zed.lma_worker_event === 'function') {
      globalThis.zedLma = new BrowserLma(
        zed.lma_worker_event,
        () => new Worker('/editor/runtime/lma-worker.js?v=lma-shared-1', { type: 'module' }),
        message => zed.show_database_notice(message),
      );
    }
  } catch (error) {
    console.warn('LMA provider could not load.', error);
  }
}

export async function prepareEditorServices(zed, notifyDatabase) {
  const rust = new BrowserRust(zed, undefined, (root, path, args) => builds.scheduleRustCheck(root, path, args));
  const builds = new BrowserRunBridge(zed, undefined, (root, result) => rust.publishCargo(root, result));
  globalThis.zedBrowserGit = new BrowserGit();
  const terminal = installNativeTerminal(builds, zed);
  const host = installNativeHost(terminal, new BrowserPython(zed), new BrowserClangd(zed), rust);
  installFileDialogs(zed, host);

  const [folder] = await Promise.all([
    host.restoreLocalFolder().catch(() => undefined),
    prepareDatabase(notifyDatabase),
    prepareLma(zed),
    installBrowserAuth(zed),
  ]);
  globalThis.zedInitialFolder = folder;
  installGitHubBridge(zed);
}
