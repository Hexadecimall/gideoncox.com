import loadClangd from './clangd.js?v=21.1.0-2';
import { LspFrames, lspFrame } from '/assets/js/zed/lsp-stream.js';
import { allocateSharedMemory } from '../shared-memory.js';
import { SDK_ROOT, sdkSourcePath } from './sdk-paths.js';
import { ProjectFlagFiles } from './build-flags.js?v=live-flags-1';
import { BUILD_CONFIG } from '../compiler/build-settings.js?v=2';

const responses = new LspFrames();
const output = new Uint8Array(16384);
const pending = [];
let clangd;
let outputLength = 0;
let stdinOffset = 0;
let wakeStdin;
let flushQueued = false;
let flagFiles;
let reparseTimer;
let projectWatchers;
const watcherId = 'browser-clangd-project-flags';

function flush() {
  flushQueued = false;
  if (!outputLength) return;
  for (const message of responses.push(output.subarray(0, outputLength))) {
    postMessage({ type: 'lsp', message });
  }
  outputLength = 0;
}

function writeStdin(message) {
  const frame = lspFrame(message);
  const newline = frame.indexOf(10) + 1;
  // The upstream transport awaits stdin separately for the header, blank line and body.
  pending.push(frame.subarray(0, newline), frame.subarray(newline, newline + 2), frame.subarray(newline + 2));
  wakeStdin?.();
  wakeStdin = undefined;
}

function projectMemory() {
  // The WASM import requires 144 MiB. Leave room to parse the first C++ preamble.
  try {
    return allocateSharedMemory(2304, 3072);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new Error('clangd could not reserve 192 MiB of shared WebAssembly memory for this project.', { cause: error });
  }
}

async function start({ root, files, module }) {
  clangd = await loadClangd({
    thisProgram: '/usr/bin/clangd',
    wasmMemory: projectMemory(),
    instantiateWasm(imports, receive) {
      receive(new WebAssembly.Instance(module, imports), module);
    },
    onAbort(error) { postMessage({ type: 'failed', message: String(error) }); },
    async stdinReady() {
      if (!pending.length) await new Promise(resolve => { wakeStdin = resolve; });
    },
    stdin() {
      const input = pending[0];
      if (!input) return null;
      if (stdinOffset === input.length) {
        pending.shift();
        stdinOffset = 0;
        return null;
      }
      return input[stdinOffset++];
    },
    stdout(byte) {
      if (!flushQueued) {
        flushQueued = true;
        queueMicrotask(flush);
      }
      output[outputLength++] = byte;
      if (outputLength === output.length) flush();
    },
    stderr() {},
  });
  clangd.FS.mkdirTree(root);
  for (const [path, bytes] of files) updateFile(path, bytes);
  flagFiles = new ProjectFlagFiles(root, files);
  if (flagFiles.generated) updateFile(`${root}/.clangd`, new TextEncoder().encode(flagFiles.generated));
  clangd.FS.chdir(root);
  postMessage({ type: 'ready' });
  clangd.callMain([`--path-mappings=${SDK_ROOT}/usr/include=/usr/include,${SDK_ROOT}/usr/lib/clang=/usr/lib/clang`, '--log=error', '--background-index=false', '--pch-storage=memory', '-j=2']);
}

function updateFile(path, bytes) {
  if (bytes === null) {
    if (clangd.FS.analyzePath(path).exists) clangd.FS.unlink(path);
    return;
  }
  clangd.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
  clangd.FS.writeFile(path, bytes);
}

function scheduleReparse() {
  clearTimeout(reparseTimer);
  // clangd 21 caches .clangd lookups for five seconds. Its save handler
  // reparses open drafts with their current contents and document versions.
  reparseTimer = setTimeout(() => {
    const uri = new URL('file:///');
    uri.pathname = flagFiles.root + '/.clangd';
    writeStdin({ jsonrpc: '2.0', method: 'textDocument/didSave', params: { textDocument: { uri: uri.href } } });
  }, 5100);
}

function forwardLsp({ formatFiles, ...message }) {
  const { method, params } = message;
  if (!method && message.id === watcherId) return;
  if (method === 'initialize') {
    const support = params.capabilities?.workspace?.didChangeWatchedFiles;
    if (support?.dynamicRegistration) {
      projectWatchers = [BUILD_CONFIG, '**/.clangd', '**/compile_flags.txt', '**/compile_commands.json'].map(pattern => ({
        globPattern: support.relativePatternSupport && params.rootUri
          ? { baseUri: params.rootUri, pattern } : flagFiles.root + '/' + pattern,
      }));
    }
  } else if (method === 'initialized' && projectWatchers) {
    const registration = {
      id: watcherId, method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: projectWatchers },
    };
    const request = { jsonrpc: '2.0', id: watcherId, method: 'client/registerCapability', params: { registrations: [registration] } };
    postMessage({ type: 'lsp', message: request });
  } else if (method === 'textDocument/formatting' || method === 'textDocument/rangeFormatting') {
    for (const [path, bytes] of formatFiles ?? []) updateFile(path, bytes);
  }
  writeStdin(message);
}

function queryHeader({ operation, path }, port) {
  let value = null;
  try {
    if (!sdkSourcePath(SDK_ROOT + (path === '/' ? '' : path))) return;
    const fs = clangd.FS;
    const stat = fs.stat(path);
    const directory = fs.isDir(stat.mode);
    if (operation === 'metadata') value = { directory, size: directory ? 0 : stat.size };
    else if (operation === 'read' && fs.isFile(stat.mode)) value = fs.readFile(path);
    else if (operation === 'read_dir' && directory) value = fs.readdir(path).filter(name => name !== '.' && name !== '..');
  } catch { /* Zed also probes for files that do not exist. */ }
  finally {
    port.postMessage(value, value instanceof Uint8Array ? [value.buffer] : []);
    port.close();
  }
}

addEventListener('message', async ({ data }) => {
  try {
    if (data.type === 'sdk-file') queryHeader(data, data.port);
    else if (data.type === 'start') await start(data);
    else if (data.type === 'file') {
      if (flagFiles.mirror(data.path, data.bytes, updateFile)) scheduleReparse();
    } else if (data.type === 'lsp') forwardLsp(data.message);
  } catch (error) {
    postMessage({ type: 'failed', message: error?.message || String(error) });
  }
});
