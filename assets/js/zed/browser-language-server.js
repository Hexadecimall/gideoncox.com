import { isBrowserProject } from './paths.js?v=local-folders-1';
import { startLanguageWorker } from './language-worker-startup.js';
import { joinBytes, LspFrames, lspFrame } from './lsp-stream.js';

const MAX_FILE = 2 * 1024 * 1024;
export const MAX_PROJECT = 16 * 1024 * 1024;
const MAX_OUTPUT = 24 * 1024 * 1024;
const MAX_PROJECT_FILES = 4000;
const READ_BATCH = 16;
const encoder = new TextEncoder();
export function isLanguageProject(path) {
  return isBrowserProject(path) || Boolean(globalThis.zedLocalFolders?.rootFor(path));
}

function projectPath(path, root) {
  return isLanguageProject(path) && path.startsWith(root + '/') && !path.includes('\0')
    && !path.slice(root.length + 1).split('/').some(part =>
      !part || ['.', '..', '.git', '.config', '.venv', '__pycache__', 'target', 'node_modules'].includes(part));
}

function pathFromUri(uri, root) {
  try {
    const url = new URL(uri);
    if (url.protocol === 'file:' && !url.host) {
      const path = decodeURIComponent(url.pathname);
      if (projectPath(path, root)) return path;
    }
  } catch { /* Ignore paths outside the virtual project. */ }
  return null;
}

export async function readProjectFile(zed, path) {
  const folders = globalThis.zedLocalFolders;
  return folders?.rootFor(path) ? folders.read(path) : zed.read_browser_file(path);
}

async function projectFileInfo(zed, folders, root, { path, handle, size }) {
  if (folders) {
    const file = await folders.openFile(path, handle);
    return { path, size: file.size, read: async () => new Uint8Array(await file.arrayBuffer()) };
  }
  if (size === undefined && zed.terminal_project_fs) {
    const metadata = await zed.terminal_project_fs(root, 'metadata', JSON.stringify([path]));
    const [kind, length] = JSON.parse(metadata);
    if (kind !== 'f') return;
    size = Number(length);
  }
  return { path, size, read: () => zed.read_browser_file(path) };
}

async function readSnapshotBytes(file) {
  if (!file || file.size > MAX_FILE) return;
  const bytes = await file.read();
  if (bytes.byteLength <= MAX_FILE) return bytes;
}

export function describeProjectFile(zed, root, path) {
  const folders = globalThis.zedLocalFolders;
  return projectFileInfo(zed, folders?.rootFor(path) ? folders : undefined, root, { path });
}

export async function readLanguageFile(zed, root, path) {
  return readSnapshotBytes(await describeProjectFile(zed, root, path));
}

async function* browserProjectEntries(zed, root, include, running) {
  if (!zed.terminal_project_fs) {
    for (const entry of JSON.parse(await zed.list_browser_paths())) {
      if (!running()) return;
      if (!entry.isDirectory && include(entry.path)) yield entry;
    }
    return;
  }

  async function* walk(directory) {
    const entries = JSON.parse(await zed.terminal_project_fs(root, 'list', JSON.stringify([directory, '1'])));
    for (let i = 0; i < entries.length; i += 2) {
      if (!running()) return;
      const path = entries[i];
      if (entries[i + 1] === 'd') {
        if (projectPath(path, root)) yield* walk(path);
      } else if (include(path)) {
        yield { path };
      }
    }
  }
  yield* walk(root);
}

export async function projectFiles(zed, root, include, running = () => true, reservedBytes = 0, prefer) {
  const folders = globalThis.zedLocalFolders;
  const local = folders?.rootFor(root);
  if (!local && zed.workspace_ready) {
    // Restored editors can start LSP before Zed exposes its workspace filesystem.
    const deadline = performance.now() + 30000;
    while (running() && !zed.workspace_ready()) {
      if (performance.now() >= deadline) throw new Error('The workspace filesystem did not finish opening.');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  if (!running() || reservedBytes >= MAX_PROJECT) return [];
  const accepts = path => projectPath(path, root) && include(path);
  const discover = (filter, limit) => local ? folders.fileHandles(root, filter, limit, running)
    : browserProjectEntries(zed, root, filter, running);
  // Keep handles for runtime data while discovering compiler inputs. Read bytes
  // in priority order and retain the same output file and byte limits.
  async function* compilerEntries() {
    const deferred = [];
    const filter = path => accepts(path) && (deferred.length < MAX_PROJECT_FILES || prefer(path));
    for await (const entry of discover(filter, 2 * MAX_PROJECT_FILES)) {
      if (prefer(entry.path)) yield entry;
      else deferred.push(entry);
    }
    yield* deferred;
  }
  const entries = prefer ? compilerEntries() : discover(accepts, MAX_PROJECT_FILES);
  const files = [];
  let remaining = MAX_PROJECT - reservedBytes;
  const read = async file => {
    try {
      const bytes = await readSnapshotBytes(file);
      if (bytes) return [file.path, bytes];
    } catch { /* Files can disappear or change while a snapshot is being taken. */ }
  };
  const append = entry => {
    if (entry && entry[1].byteLength <= remaining) {
      remaining -= entry[1].byteLength;
      files.push(entry);
    }
  };
  async function readBatch(entries) {
    const results = await Promise.allSettled(entries.map(entry =>
      projectFileInfo(zed, local ? folders : undefined, root, entry)));
    const limit = Math.min(MAX_FILE, remaining);
    const batch = results.map(result => result.value).filter(file => file && (file.size ?? 0) <= limit);
    if (!running()) return;
    if (batch.reduce((sum, file) => sum + (file.size ?? MAX_FILE), 0) <= remaining) {
      (await Promise.all(batch.map(read))).forEach(append);
    } else {
      // Near the byte limit, preserve traversal order and leave room for smaller files.
      for (const file of batch) {
        if (!remaining || !running()) break;
        if ((file.size ?? 0) <= remaining) append(await read(file));
      }
    }
  }
  let batch = [];
  let count = 0;
  for await (const entry of entries) {
    if (!running()) break;
    batch.push(entry);
    count++;
    if (batch.length === READ_BATCH) {
      await readBatch(batch);
      batch = [];
      if (!remaining || !running()) break;
    }
    if (count === MAX_PROJECT_FILES) break;
  }
  if (remaining && running() && batch.length) await readBatch(batch);
  return files;
}

class BrowserLspProcess {
  constructor(zed, root, makeWorker, command, initializeOptions, includePath, formatConfigFiles) {
    this.zed = zed;
    this.root = root;
    this.makeWorker = makeWorker;
    this.command = command;
    this.initializeOptions = initializeOptions;
    this.includePath = includePath;
    this.formatConfigFiles = formatConfigFiles;
    this.input = new LspFrames();
    this.output = [];
    this.outputLength = 0;
    this.error = new Uint8Array();
    this.exitCode = null;
    this.failure = '';
    this.ready = new Promise(resolve => { this.finishStarting = resolve; });
    this.writeQueue = Promise.resolve();
  }

  launchWorker(startMessage) {
    const worker = this.makeWorker();
    this.worker = worker;
    this.bindWorker(worker);
    worker.postMessage(startMessage);
  }

  bindWorker(worker) {
    const { command } = this;
    worker.addEventListener('message', async ({ data }) => {
      if (this.exitCode !== null || worker !== this.worker) return;
      try {
        if (data.type === 'ready') {
          this.retryStartMessage = null;
          clearTimeout(this.startTimer);
          this.finishStarting(true);
        } else if (data.type === 'failed') {
          this.close(1, data.message);
        } else if (data.type === 'lsp') {
          let message = data.message;
          const prepare = this.prepareLocations?.(message.result, data.sources);
          if (prepare) {
            try { await prepare; }
            catch (error) {
              message = { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: error.message } };
            }
            if (this.exitCode !== null || worker !== this.worker) return;
          }
          const frame = lspFrame(message);
          this.outputLength += frame.byteLength;
          if (this.outputLength > MAX_OUTPUT) throw new Error(`${command} output exceeded its buffer limit.`);
          this.output.push(frame);
          this.reader?.();
        }
      } catch (error) { this.close(1, error.message); }
    });
    worker.addEventListener('error', event => {
      event.preventDefault();
      if (this.exitCode !== null || worker !== this.worker) return;
      // Browsers can report a module-worker startup failure without an error message.
      // Retry once, before any queued LSP input has been sent.
      if (!event.message && this.retryStartMessage) {
        const startMessage = this.retryStartMessage;
        this.retryStartMessage = null;
        worker.terminate();
        try { this.launchWorker(startMessage); }
        catch (error) { this.close(1, error.message); }
        return;
      }
      this.close(1, event.message || `${command} worker failed.`);
    });
    worker.addEventListener('messageerror', () => {
      if (worker === this.worker) this.close(1, `${command} sent an invalid message.`);
    });
  }

  start(prepareRuntime) {
    return startLanguageWorker(() => {
      if (this.exitCode !== null) return;
      // Waiting for a WebKit startup slot is independent of this server's startup budget.
      this.startTimer = setTimeout(() => this.close(1, `${this.command} timed out while starting.`), 90000);
      this.prepareWorker(prepareRuntime).catch(error => this.close(1, error?.message ?? String(error)));
      return this.ready;
    });
  }

  async prepareWorker(prepareRuntime) {
    const [files, runtime] = await Promise.all([
      projectFiles(this.zed, this.root, this.includePath, () => this.exitCode === null),
      prepareRuntime?.(),
    ]);
    if (this.exitCode !== null) return;
    this.retryStartMessage = { type: 'start', root: this.root, files, ...runtime };
    this.launchWorker(this.retryStartMessage);
    this.onProjectSnapshot?.(files);
  }

  read() {
    if (this.outputLength || this.exitCode !== null) return Promise.resolve(this.takeOutput());
    return new Promise(resolve => {
      this.reader = () => { this.reader = null; resolve(this.takeOutput()); };
    });
  }

  takeOutput() {
    const stdout = joinBytes(this.output);
    const stderr = this.error;
    this.output = [];
    this.outputLength = 0;
    this.error = new Uint8Array();
    return { stdout, stderr, ended: this.exitCode !== null, exitCode: this.exitCode, signal: null };
  }

  async syncFile(uri, text, removed = false) {
    const path = pathFromUri(uri, this.root);
    if (!path) return;
    let bytes = null;
    if (!removed) {
      try { bytes = typeof text === 'string' ? encoder.encode(text) : await readLanguageFile(this.zed, this.root, path); }
      catch { return; }
      if (!bytes || bytes.byteLength > MAX_FILE) return;
    }
    if (this.exitCode === null) this.worker.postMessage({ type: 'file', path, bytes });
  }

  async readFormatConfig(uri) {
    const path = pathFromUri(uri, this.root);
    if (!path) return [];
    const paths = [];
    for (let directory = path.slice(0, path.lastIndexOf('/')); ; directory = directory.slice(0, directory.lastIndexOf('/'))) {
      for (const name of this.formatConfigFiles) paths.push(`${directory}/${name}`);
      if (directory === this.root) break;
    }
    const results = await Promise.allSettled(paths.map(path => readLanguageFile(this.zed, this.root, path)));
    // Explicitly missing entries remove rules left behind in a worker snapshot.
    return results.flatMap((result, index) => {
      if (result.status === 'fulfilled') return [[paths[index], result.value ?? null]];
      const error = result.reason;
      return error?.name === 'NotFoundError' || error?.message === 'File does not exist.'
        ? [[paths[index], null]] : [];
    });
  }

  write(bytes) {
    const data = new Uint8Array(bytes).slice();
    this.writeQueue = this.writeQueue.then(async () => {
      if (!await this.ready || this.exitCode !== null) throw new Error(this.failure || `${this.command} stopped.`);
      for (const message of this.input.push(data)) {
        const { method, params } = message;
        if (method === 'initialize' && this.initializeOptions) {
          message.params = {
            ...params,
            initializationOptions: {
              ...this.initializeOptions,
              ...params?.initializationOptions,
            },
          };
        } else if (method === 'textDocument/didOpen') {
          await this.syncFile(params?.textDocument?.uri, params?.textDocument?.text);
        } else if (method === 'textDocument/didSave') {
          await this.syncFile(params?.textDocument?.uri, params?.text);
        } else if (method === 'workspace/didChangeWatchedFiles') {
          for (const { uri, type } of params?.changes ?? []) await this.syncFile(uri, undefined, type === 3);
        } else if ((method === 'textDocument/formatting' || method === 'textDocument/rangeFormatting') && this.formatConfigFiles) {
          message.formatFiles = await this.readFormatConfig(params?.textDocument?.uri);
        } else if (method === 'exit') {
          this.close();
          return;
        }
        if (this.exitCode === null) this.worker.postMessage({ type: 'lsp', message });
      }
    });
    return this.writeQueue.catch(error => { this.close(1, error.message); throw error; });
  }

  close(code = 0, reason = '') {
    if (this.exitCode !== null) return;
    clearTimeout(this.startTimer);
    this.retryStartMessage = null;
    this.exitCode = code;
    this.failure = reason;
    this.error = encoder.encode(reason);
    this.finishStarting(false);
    this.worker?.terminate();
    this.onExit?.();
    this.reader?.();
  }
}

export class BrowserLanguageServer {
  constructor(zed, { command, makeWorker, initializeOptions, includePath, formatConfigFiles, prepareRuntime }) {
    this.zed = zed;
    this.makeWorker = makeWorker;
    this.command = command;
    this.initializeOptions = initializeOptions;
    this.includePath = includePath;
    this.formatConfigFiles = formatConfigFiles;
    this.prepareRuntime = prepareRuntime;
    this.prefix = `browser-${command}:`;
    this.running = new Map();
  }

  accepts(options) { return options.command === this.command && isLanguageProject(options.cwd); }
  owns(id) { return typeof id === 'string' && id.startsWith(this.prefix); }

  async processOpen(options) {
    if (!this.accepts(options)) throw new Error(`Browser ${this.command} opens browser files only.`);
    if (!globalThis.crossOriginIsolated) throw new Error('Open the top-level Zed page to enable WebAssembly language tools.');
    const id = this.prefix + crypto.randomUUID();
    const process = new BrowserLspProcess(this.zed, options.cwd, this.makeWorker, this.command,
      this.initializeOptions, this.includePath, this.formatConfigFiles);
    if (this.restoreProject) process.onProjectSnapshot = files => this.restoreProject(process, files);
    this.running.set(id, process);
    process.start(this.prepareRuntime).catch(error => process.close(1, error?.message ?? String(error)));
    return { id, pid: 0 };
  }

  get(id) {
    const process = this.running.get(id);
    if (!process) throw new Error(`${this.command} stopped.`);
    return process;
  }

  async processRead(id) {
    const result = await this.get(id).read();
    if (result.ended) this.running.delete(id);
    return result;
  }

  processWrite(id, bytes) { return this.get(id).write(bytes); }
  async processEndInput(id) { this.running.get(id)?.close(); }
  async processKill(id) { this.running.get(id)?.close(1); }
  async processClose(id) {
    this.running.get(id)?.close();
    this.running.delete(id);
  }

  close() {
    for (const process of this.running.values()) process.close();
    this.running.clear();
  }
}
