import { BrowserLanguageServer } from './browser-language-server.js?v=pyright-start-1';

import { sourceLocations } from '../../../editor/runtime/rust/source-locations.js';
import { SYSROOT } from '../../../editor/runtime/rust/standard-library.js';
import { analysisBytes, isCargoInput, restoreRegistries } from '../../../editor/runtime/rust/registry-cache.js?v=registry-output-1';

const MAX_GENERATED_BYTES = 8 * 1024 * 1024;
const MAX_BUILD_PACKAGES = 32;

function loadRustRuntime(signal) {
  const worker = new Worker('/editor/runtime/rust/load-runtime.js?v=atomic-parker-1', { type: 'module' });
  return new Promise((resolve, reject) => {
    signal.onabort = () => reject(new Error('Rust language server startup was cancelled.'));
    worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data);
    worker.onerror = event => reject(new Error(event.message || 'Could not prepare rust-analyzer.'));
    worker.onmessageerror = () => reject(new Error('Could not share the Rust runtime.'));
    worker.postMessage({});
  }).finally(() => {
    signal.onabort = null;
    worker.terminate();
  });
}

export class BrowserRust extends BrowserLanguageServer {
  constructor(zed, makeWorker = () => new Worker('/editor/runtime/rust/worker.js?v=clippy-save-settings-1', { type: 'module' }),
    checkOnSave, loadRuntime = loadRustRuntime) {
    super(zed, {
      command: 'rust-analyzer', makeWorker,
      includePath: path => isCargoInput(path) || /\.(?:rs|toml|json|md|txt)$/.test(path),
      formatConfigFiles: ['.rustfmt.toml', 'rustfmt.toml', 'Cargo.toml'],
    });
    this.buildOutputs = new Map();
    this.cargoChecks = new Map();
    this.registries = new Map();
    this.registryRestores = new Set();
    this.checkOnSave = checkOnSave;
    this.prepareRuntime = () => {
      if (!this.runtime) {
        this.loading = new AbortController();
        const pending = loadRuntime(this.loading.signal).catch(error => {
          if (this.runtime === pending) this.runtime = undefined;
          throw error;
        });
        this.runtime = pending;
      }
      return this.runtime;
    };
  }

  async restoreProject(server, files, restore = restoreRegistries) {
    // A build can finish while IndexedDB is reading an older graph. Suppress
    // that workspace only, including builds that remove its last dependency.
    const rebuilt = new Set();
    const changed = new Set();
    this.registryRestores.add(rebuilt);
    try {
      const inputs = files.filter(([path]) => isCargoInput(path));
      await restore(server.root, inputs, (root, workspace, registry) => {
        const key = root + workspace.slice('/workspace'.length);
        if (server.exitCode !== null || rebuilt.has(key)) return;
        this.replaceRegistry(root, key, registry, changed);
      });
    } catch { /* A missing cache leaves rust-analyzer's local project available. */ }
    finally {
      this.registryRestores.delete(rebuilt);
      this.refreshChangedRegistries(changed);
    }
  }

  async processOpen(options) {
    const process = await super.processOpen(options);
    const server = this.get(process.id);
    server.onExit = () => {
      server.registrySnapshots = undefined;
      if (![...this.running.values()].some(process => process.exitCode === null)) {
        this.loading?.abort();
        this.loading = undefined;
        this.runtime = undefined;
      }
    };
    server.prepareLocations = (result, sources) => this.prepareLocations(result, server.root, sources);
    this.refreshRegistry(server);
    server.ready.then(ready => {
      if (!ready || server.exitCode !== null) return;
      server.worker.addEventListener('message', ({ data }) => {
        if (data?.type === 'clippy-on-save' && server.exitCode === null) this.checkOnSave?.(server.root, data.path, data.args);
      });
    });
    this.refreshBuildOutput(server);
    this.refreshCargoDiagnostics(server);
    return process;
  }

  publishCargo(root, { buildOutput, cargoDiagnostics, diagnosticSource = 'cargo' }) {
    if (buildOutput) this.publishBuild(root, buildOutput);
    if (!cargoDiagnostics) return;
    const key = `${diagnosticSource}:${root}`;
    this.cargoChecks.delete(key);
    if (cargoDiagnostics.length) this.cargoChecks.set(key, cargoDiagnostics);
    if (this.cargoChecks.size > MAX_BUILD_PACKAGES) this.cargoChecks.delete(this.cargoChecks.keys().next().value);
    for (const process of this.running.values()) this.refreshCargoDiagnostics(process);
  }

  prepareLocations(result, root, sources) {
    if (!result) return;
    const paths = sourceLocations(result);
    if (!paths.size) return;
    const writes = [];
    const materialize = (path, bytes) => this.zed.read_browser_file(path)
      .catch(() => this.zed.write_browser_file(path, bytes));
    for (const [path, bytes] of sources ?? []) {
      if (path.startsWith('/zed-generated/') && paths.delete(path)) writes.push(materialize(path, bytes));
    }
    for (const path of paths) {
      if (!path.startsWith(SYSROOT + '/') || !this.runtime) continue;
      paths.delete(path);
      writes.push(this.runtime.then(({ stdlib }) => {
        const bytes = stdlib.files.get(path);
        if (bytes) return materialize(path, bytes);
      }));
    }
    if ([...paths].some(path => path.startsWith('/cargo-home/registry/'))) {
      for (const snapshot of this.snapshotsFor(root)) {
        for (const { files } of snapshot.libraries) {
          for (const [path, bytes] of files) {
            if (paths.delete(path)) writes.push(materialize(path, bytes));
          }
        }
      }
    }
    if (writes.length) return Promise.all(writes);
  }

  snapshotsFor(root) {
    return [...this.registries.values()].filter(snapshot => snapshot.links.some(({ source }) => {
      if (!source.startsWith('/workspace/')) return false;
      return (snapshot.root + source.slice('/workspace'.length)).startsWith(root + '/');
    }));
  }

  async refreshRegistry(process) {
    if (!await process.ready || process.exitCode !== null) return;
    const snapshots = this.snapshotsFor(process.root);
    const previous = process.registrySnapshots ?? [];
    if (snapshots.length === previous.length && snapshots.every((snapshot, i) => snapshot === previous[i])) return;
    process.worker.postMessage({ type: 'registry', snapshots });
    process.registrySnapshots = snapshots;
  }

  publishRegistry(root, workspace, registry) {
    const key = root + workspace.slice('/workspace'.length);
    for (const rebuilt of this.registryRestores) rebuilt.add(key);
    const changed = new Set();
    this.replaceRegistry(root, key, registry, changed);
    this.refreshChangedRegistries(changed);
  }

  replaceRegistry(root, key, registry, changed) {
    changed.add(key);
    this.registries.delete(key);
    if (registry.links.length || registry.libraries.length) {
      this.registries.set(key, { ...registry, root, size: analysisBytes(registry) });
    }
    let total = [...this.registries.values()].reduce((sum, snapshot) => sum + snapshot.size, 0);
    for (const [path, snapshot] of this.registries) {
      if (total <= MAX_GENERATED_BYTES && this.registries.size <= MAX_BUILD_PACKAGES) break;
      this.registries.delete(path);
      total -= snapshot.size;
      changed.add(path);
    }
  }

  refreshChangedRegistries(changed) {
    const paths = [...changed];
    for (const process of this.running.values()) {
      if (paths.some(path => path === process.root || path.startsWith(process.root + '/')
          || process.root.startsWith(path + '/'))) this.refreshRegistry(process);
    }
  }

  publishBuild(root, { manifests, packages, workspace, registry }) {
    if (registry && (workspace === '/workspace' || workspace?.startsWith('/workspace/'))) {
      this.publishRegistry(root, workspace, registry);
    }
    const changed = new Set();
    const absolute = relative => `${root}/${relative}`;
    for (const manifest of manifests) {
      const path = absolute(manifest);
      if (this.buildOutputs.delete(path)) changed.add(path);
    }
    for (const output of packages) {
      const manifest = absolute(output.manifest);
      // All servers analyzing this build should open the same generated buffer.
      const generatedDir = '/zed-generated/' + crypto.randomUUID();
      this.buildOutputs.set(manifest, { ...output, manifest, root, generatedDir });
      changed.add(manifest);
    }
    let bytes = 0;
    for (const output of this.buildOutputs.values()) {
      for (const [, file] of output.files) bytes += file.byteLength;
    }
    for (const [manifest, output] of this.buildOutputs) {
      if (bytes <= MAX_GENERATED_BYTES && this.buildOutputs.size <= MAX_BUILD_PACKAGES) break;
      for (const [, file] of output.files) bytes -= file.byteLength;
      this.buildOutputs.delete(manifest);
      changed.add(manifest);
    }
    for (const process of this.running.values()) {
      if ([...changed].some(manifest => manifest.startsWith(process.root + '/'))) this.refreshBuildOutput(process);
    }
  }

  async refreshBuildOutput(process) {
    if (!await process.ready || process.exitCode !== null) return;
    const packages = [...this.buildOutputs.values()].filter(output => output.manifest.startsWith(process.root + '/'));
    process.worker.postMessage({ type: 'build-output', packages });
  }

  async refreshCargoDiagnostics(process) {
    if (!await process.ready || process.exitCode !== null) return;
    const latest = new Map();
    for (const files of this.cargoChecks.values()) {
      for (const file of files) {
        if (!file.path.startsWith(process.root + '/')) continue;
        const previous = latest.get(file.path);
        if (previous?.digest === file.digest) {
          latest.set(file.path, { ...file, items: [...previous.items, ...file.items] });
        } else {
          latest.set(file.path, file);
        }
      }
    }
    process.worker.postMessage({ type: 'cargo-diagnostics', files: [...latest.values()] });
  }
}
