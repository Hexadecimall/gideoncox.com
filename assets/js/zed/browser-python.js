import { isBrowserProject } from './paths.js?v=local-folders-1';
import { isLanguageProject, projectFiles, readLanguageFile } from './browser-language-server.js?v=pyright-start-1';
import { startLanguageWorker } from './language-worker-startup.js';
import { joinBytes, LspFrames, lspFrame } from './lsp-stream.js';
import { applyDocumentChanges, documentReplacement, formatPython } from './python-format.js?v=ruff-range-1';
import { PYRIGHT_VERSION as VERSION, PythonStubs, translateStubUris } from './python-stubs.js';

const VENDOR = new URL('../../vendor/pyright/', import.meta.url);
const WORKER = `/editor/runtime/python/pyright-worker.js?v=${VERSION}-actions-1`;
const COMMAND = 'zed-browser-pyright';
const MAX_OUTPUT = 24 * 1024 * 1024;
const MAX_SESSIONS = 4;
const SYNC_BATCH = 16;
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

async function contentDigest(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return String.fromCharCode(...new Uint8Array(digest));
}

let stdlib;
function loadTypeshed() {
  if (!stdlib) {
    stdlib = fetch(new URL(`typeshed-stdlib.json?v=${VERSION}`, VENDOR)).then(response => {
      if (!response.ok) throw new Error('Could not load the Python standard library stubs.');
      return response.json();
    }).catch(error => { stdlib = undefined; throw error; });
  }
  return stdlib;
}

export { isBrowserProject };

function isPythonInput(path) {
  return isLanguageProject(path) && /(?:\.py[wi]?|\/pyrightconfig\.json|\/pyproject\.toml)$/.test(path)
    && !path.split('/').some(part => part === '.git' || part === '.venv' || part === '__pycache__');
}

function filePath(uri) {
  try {
    const url = new URL(uri);
    if (url.protocol === 'file:' && !url.host) {
      const path = decodeURIComponent(url.pathname);
      return isPythonInput(path) ? path : null;
    }
  } catch { /* Ignore non-project URIs. */ }
  return null;
}

class PyrightProcess {
  constructor(zed, makeWorker, typeshed, root, format) {
    this.zed = zed;
    this.makeWorker = makeWorker;
    this.typeshed = typeshed;
    this.root = root;
    this.format = format;
    this.documents = new Map();
    this.diskDigests = new Map();
    this.writeQueue = Promise.resolve();
    this.input = new LspFrames();
    this.output = [];
    this.outputLength = 0;
    this.error = new Uint8Array();
    this.exitCode = null;
    this.reader = null;
    this.ready = new Promise(resolve => { this.finishStarting = resolve; });
  }

  start() {
    startLanguageWorker(() => {
      if (this.exitCode !== null) return;
      this.startTimer = setTimeout(() => this.close(1, 'Pyright timed out while starting.'), 90000);
      try { this.launchWorker(true); }
      catch (error) { this.close(1, error.message); }
      return this.ready;
    });
  }

  launchWorker(canRetry) {
    const worker = this.makeWorker();
    this.worker = worker;
    let booted = false;
    worker.addEventListener('message', ({ data }) => {
      if (this.exitCode !== null || this.worker !== worker) return;
      if (data?.type === 'pyright/ready') {
        booted = true;
        clearTimeout(this.startTimer);
        this.finishStarting(true);
        return;
      }
      if (data?.jsonrpc !== '2.0') return;
      try {
        if (data.method === 'workspace/configuration') {
          // Pyright sends an empty scope URI for the default workspace.
          // Zed requires an absolute URI on configuration requests.
          for (const item of data.params.items) {
            try { new URL(item.scopeUri); }
            catch { item.scopeUri = this.rootUri; }
          }
        }
        if (data.method === 'client/registerCapability' && this.relativeWatchers) {
          for (const registration of data.params.registrations) {
            if (registration.method !== 'workspace/didChangeWatchedFiles') continue;
            for (const watcher of registration.registerOptions.watchers) {
              if (typeof watcher.globPattern === 'string' && !watcher.globPattern.startsWith('/')) {
                watcher.globPattern = { baseUri: this.rootUri, pattern: watcher.globPattern };
              }
            }
          }
        }
        if (data.id === this.initializeId && data.result?.capabilities) {
          data.result.capabilities.documentFormattingProvider = true;
          data.result.capabilities.documentRangeFormattingProvider = true;
        }
        translateStubUris(data, true);
        this.receive(data);
      } catch (error) { this.close(1, error.message); }
    });
    worker.addEventListener('error', event => {
      event.preventDefault();
      if (this.exitCode !== null || this.worker !== worker) return;
      if (!event.message && !booted && canRetry) {
        worker.terminate();
        try { this.launchWorker(false); }
        catch (error) { this.close(1, error.message); }
        return;
      }
      this.close(1, event.message || (booted ? 'The Pyright worker stopped.' : 'Pyright could not load its worker.'));
    });
    worker.addEventListener('messageerror', () => {
      if (this.worker === worker) this.close(1, 'Pyright worker sent an invalid message.');
    });
    worker.postMessage({ type: 'browser/boot', mode: 'foreground' });
  }

  receive(message) {
    if (this.exitCode !== null) return;
    const frame = lspFrame(message);
    if (frame.byteLength + this.outputLength > MAX_OUTPUT) {
      throw new Error('Python language server output exceeded its buffer limit.');
    }
    this.output.push(frame);
    this.outputLength += frame.byteLength;
    this.reader?.();
  }

  async formatDocument(id, { textDocument: { uri }, options, range }) {
    const text = this.documents.get(uri);
    const send = response => this.receive({ jsonrpc: '2.0', id, ...response });
    if (text === undefined) { send({ result: null }); return; }
    try {
      const settings = { format: { 'indent-style': options?.insertSpaces === false ? 'tab' : 'space' } };
      if (Number.isInteger(options?.tabSize) && options.tabSize > 0 && options.tabSize <= 32) {
        settings['indent-width'] = options.tabSize;
      }
      const { projectFormatOptions } = await import('./ruff-project.js?v=path-1');
      const path = filePath(uri);
      const projectSettings = await projectFormatOptions(this.zed, this.root, path, settings);
      const formatted = await this.format(text, projectSettings, path, range);
      if (this.documents.get(uri) !== text) {
        send({ error: { code: -32801, message: 'The document changed during formatting.' } });
      } else if (range) {
        send({ result: formatted ? [formatted] : [] });
      } else send({ result: documentReplacement(text, formatted) });
    } catch (error) {
      send({ error: { code: -32603, message: error.message ?? String(error) } });
    }
  }

  read() {
    if (!this.outputLength && this.exitCode === null) {
      return new Promise(resolve => {
        this.reader = () => { this.reader = null; resolve(this.takeOutput()); };
      });
    }
    return Promise.resolve(this.takeOutput());
  }

  takeOutput() {
    const stdout = joinBytes(this.output);
    const stderr = this.error;
    this.output = [];
    this.outputLength = 0;
    this.error = new Uint8Array();
    return { stdout, stderr, ended: this.exitCode !== null, exitCode: this.exitCode, signal: null };
  }

  send(message) {
    if (this.exitCode === null) this.worker.postMessage(message);
  }

  async initialFiles(snapshot) {
    const files = Object.create(null);
    for (let offset = 0; offset < snapshot.length; offset += SYNC_BATCH) {
      await Promise.all(snapshot.slice(offset, offset + SYNC_BATCH).map(async ([path, bytes]) => {
        this.diskDigests.set(path, await contentDigest(bytes));
        files[path] = textDecoder.decode(bytes);
      }));
    }
    return files;
  }

  async changedFile(uri, path, text) {
    let bytes;
    if (typeof text === 'string') {
      bytes = textEncoder.encode(text);
    } else {
      try { bytes = await readLanguageFile(this.zed, this.root, path); }
      catch { return; } // A watched file can disappear before the read.
      if (!bytes) return;
    }
    const digest = await contentDigest(bytes);
    if (this.diskDigests.get(path) === digest) return;
    this.diskDigests.set(path, digest);
    return { uri, text: text ?? textDecoder.decode(bytes) };
  }

  async syncDocument(uri, text) {
    const path = filePath(uri);
    if (!path?.startsWith(this.root + '/')) return;
    const file = await this.changedFile(uri, path, text);
    if (file) this.send({ jsonrpc: '2.0', method: 'pyright/createFile', params: file });
  }

  async syncWatchedFiles(changes) {
    const latest = new Map();
    let projectFilesChanged = false;
    for (const change of changes) {
      const path = filePath(change.uri);
      if (path?.startsWith(this.root + '/')) latest.set(path, change);
    }
    const pending = [];
    const flush = async () => {
      const files = (await Promise.all(pending)).filter(Boolean);
      pending.length = 0;
      // The worker takes one positional JSON-RPC argument containing the file list.
      if (files.length) this.send({ jsonrpc: '2.0', method: 'pyright/createFiles', params: [files] });
    };
    for (const [path, { uri, type }] of latest) {
      if (type === 3) {
        if (this.diskDigests.delete(path)) {
          projectFilesChanged = true;
          this.send({ jsonrpc: '2.0', method: 'pyright/deleteFile', params: { uri } });
        }
      } else {
        const known = this.diskDigests.has(path);
        pending.push(this.changedFile(uri, path).then(file => {
          if ((!known && file) || (type === 1 && this.diskDigests.has(path))) projectFilesChanged = true;
          return file;
        }));
        if (pending.length === SYNC_BATCH) await flush();
      }
    }
    if (pending.length) await flush();
    if (projectFilesChanged) {
      // Pyright's browser filesystem has no native watcher. Refresh its list of
      // tracked sources so project-wide operations include unopened new files.
      this.send({ jsonrpc: '2.0', method: 'workspace/didChangeConfiguration', params: { settings: null } });
    }
  }

  write(bytes) {
    const messages = this.input.push(bytes);
    this.writeQueue = this.writeQueue.then(() => this.handleMessages(messages));
    return this.writeQueue;
  }

  async handleMessages(messages) {
    if (!await this.ready) throw new Error(this.failure || 'Python language server stopped.');
    for (const message of messages) {
      if (this.exitCode !== null) throw new Error('Python language server stopped.');
      translateStubUris(message, false);
      const { method, params } = message;
      if (method === 'initialize') {
        this.initializeId = message.id;
        const [stubs, bytes] = await Promise.all([
          this.typeshed(), projectFiles(this.zed, this.root, isPythonInput, () => this.exitCode === null),
        ]);
        const files = await this.initialFiles(bytes);
        this.rootUri = params.rootUri;
        this.relativeWatchers = params.capabilities?.workspace?.didChangeWatchedFiles?.relativePatternSupport;
        // Each worker owns one virtual project. The pinned worker waits
        // indefinitely for named workspace folders to finish initialization.
        message.params = {
          ...params,
          workspaceFolders: null,
          capabilities: {
            ...params?.capabilities,
            workspace: { ...params?.capabilities?.workspace, workspaceFolders: false },
          },
          initializationOptions: { ...params?.initializationOptions, files: { ...stubs, ...files } },
        };
      } else if (method === 'workspace/didChangeWorkspaceFolders') {
        continue;
      } else if (method === 'textDocument/didOpen' && filePath(params?.textDocument?.uri)) {
        this.documents.set(params.textDocument.uri, params.textDocument.text);
        await this.syncDocument(params.textDocument.uri, params.textDocument.text);
      } else if (method === 'textDocument/didChange') {
        const uri = params.textDocument.uri;
        if (this.documents.has(uri)) {
          this.documents.set(uri, applyDocumentChanges(this.documents.get(uri), params.contentChanges));
        }
      } else if (method === 'textDocument/didClose') {
        this.documents.delete(params.textDocument.uri);
      } else if (method === 'textDocument/formatting' || method === 'textDocument/rangeFormatting') {
        if (method === 'textDocument/rangeFormatting' && !params?.range) {
          this.receive({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Missing formatting range.' } });
          continue;
        }
        this.formatDocument(message.id, params).catch(error => this.close(1, error.message));
        continue;
      } else if (method === 'textDocument/didSave') {
        await this.syncDocument(params?.textDocument?.uri, params?.text);
      } else if (method === 'workspace/didChangeWatchedFiles') {
        await this.syncWatchedFiles(params?.changes ?? []);
      } else if (method === 'exit') {
        this.close();
        return;
      }
      this.send(message);
    }
  }

  close(code = 0, message = '') {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.error = new TextEncoder().encode(message);
    this.failure = message;
    clearTimeout(this.startTimer);
    this.finishStarting(false);
    this.worker?.terminate();
    this.reader?.();
  }
}

export class BrowserPython {
  constructor(zed, makeWorker = () => new Worker(WORKER), typeshed = loadTypeshed, format = formatPython) {
    this.zed = zed;
    this.makeWorker = makeWorker;
    this.typeshed = typeshed;
    this.format = format;
    this.stubFiles = new PythonStubs(typeshed);
    this.running = new Map();
  }

  owns(id) { return typeof id === 'string' && id.startsWith('browser-python:'); }
  accepts(options) {
    return (options.command === COMMAND && isBrowserProject(options.cwd))
      || (options.command === 'pyright-langserver' && Boolean(globalThis.zedLocalFolders?.rootFor(options.cwd)));
  }

  async processOpen(options) {
    if (!this.accepts(options)) throw new Error('The Python worker opens browser files only.');
    if (this.running.size >= MAX_SESSIONS) throw new Error('Too many Python projects are open.');
    const id = 'browser-python:' + crypto.randomUUID();
    const process = new PyrightProcess(this.zed, this.makeWorker, this.typeshed, options.cwd, this.format);
    this.running.set(id, process);
    process.start();
    return { id, pid: 0 };
  }

  async processRead(id) {
    const process = this.get(id);
    const result = await process.read();
    if (result.ended) this.running.delete(id);
    return result;
  }

  get(id) {
    const process = this.running.get(id);
    if (!process) throw new Error('Python language server stopped.');
    return process;
  }

  async processWrite(id, bytes) {
    const process = this.get(id);
    try { await process.write(bytes); }
    catch (error) { process.close(1, error.message); throw error; }
  }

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
