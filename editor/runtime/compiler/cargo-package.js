// Run Cargo's package generator against a copy-on-write view of the open project.
import { Directory, File, PreopenDirectory } from '../rust/wasi/index.js';
import { loadModule } from './assets.js';
import { runRustTool } from './rustc.js?v=archive-mount-1';

const encoder = new TextEncoder();
const decoder = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const valueOptions = new Set(['--edition', '--name', '--registry', '--vcs', '--color', '--config', '-Z']);

// WASI libc starts at /. Resolve positional paths with Ark's current directory,
// including for cargo init with its implicit "." argument.
function packageArguments(action, args, resolve) {
  const result = [];
  let positional = false;
  let paths = 0;
  let editionSpecified = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!positional && arg === '--') {
      positional = true;
      result.push(arg);
    } else if (!positional && arg.startsWith('-')) {
      const [key, inline] = arg.split('=', 2);
      if (key === '--edition') editionSpecified = true;
      if (key === '--vcs' && (inline ?? args[i + 1]) !== 'none') {
        throw new Error('Use --vcs none to create the package, then initialize its repository in Zed.');
      }
      result.push(arg);
      if (valueOptions.has(key) && inline === undefined && i + 1 < args.length) result.push(args[++i]);
    } else {
      result.push(resolve(arg));
      paths++;
    }
  }
  // Cargo defaults to 2024, but the bundled rustc 1.83 supports 2021 on stable.
  if (!editionSpecified) result.unshift('--edition', '2021');
  if (action === 'init' && !paths) result.push(resolve('.'));
  return result;
}

class ProjectFile extends File {
  constructor(path, fs) {
    super([]);
    this.path = path;
    this.fs = fs;
  }

  get size() {
    return this.original === undefined ? BigInt(this.fs('metadata', this.path)[1]) : super.size;
  }

  path_open(...args) {
    if (this.original === undefined) {
      [this.original] = this.fs('read', this.path);
      this.data = encoder.encode(this.original);
    }
    return super.path_open(...args);
  }
}

function projectView(root, fs) {
  const opened = new Map();
  function directory(path) {
    const dir = new Directory(new Map());
    Object.defineProperty(dir, 'contents', { configurable: true, get() {
      const entries = fs('list', path, '1');
      const contents = new Map();
      for (let i = 0; i < entries.length; i += 2) {
        const child = entries[i];
        const name = child.slice(path.length + 1);
        contents.set(name, entries[i + 1] === 'd' ? directory(child) : new ProjectFile(child, fs));
      }
      Object.defineProperty(dir, 'contents', { value: contents });
      opened.set(path, { contents, originals: new Map(contents) });
      return contents;
    } });
    return dir;
  }

  function changes() {
    const edits = [];
    function add(path, entry) {
      if (entry instanceof Directory) {
        edits.push({ path, directory: true });
        for (const [name, child] of entry.contents) add(path + '/' + name, child);
      } else {
        edits.push({ path, text: decoder().decode(entry.data) });
      }
    }
    for (const [path, { contents, originals }] of opened) {
      for (const [name, original] of originals) {
        const entry = contents.get(name);
        if (entry === original && original.original === undefined) continue;
        if (!entry || !(entry instanceof File) || original.original === undefined) {
          throw new Error('Cargo unexpectedly replaced ' + path + '/' + name);
        }
        const text = decoder().decode(entry.data);
        if (text !== original.original) edits.push({ path: path + '/' + name, original: original.original, text });
      }
      for (const [name, entry] of contents) if (!originals.has(name)) add(path + '/' + name, entry);
    }
    // Commit workspace membership after its new package exists.
    return edits.sort((a, b) => Number(a.original !== undefined) - Number(b.original !== undefined));
  }
  return { directory: directory(root), changes };
}

export async function createCargoPackage({ action, programArgs }, root, resolve, fs, interrupted) {
  const args = packageArguments(action, programArgs, resolve);
  const project = projectView(root, fs);
  const mount = new PreopenDirectory(root, new Map());
  mount.dir = project.directory;
  const home = new PreopenDirectory('/cargo-home', new Map());
  const chunks = [];
  const output = bytes => chunks.push(bytes.slice());
  const code = await runRustTool({
    wasmModule: await loadModule('cargo.wasm.gz'), directories: [mount, home],
    args: ['cargo', action, ...args], env: ['HOME=/cargo-home', 'CARGO_HOME=/cargo-home', 'CARGO_NEW_VCS=none'],
    stdout: output, stderr: output, spawn: () => ({ code: 1, stdout: [], stderr: [] }),
  });
  const stream = decoder();
  const text = chunks.map(bytes => stream.decode(bytes, { stream: true })).join('') + stream.decode();
  if (interrupted()) throw new Error('Cargo interrupted.');
  if (code === 0) {
    const edits = project.changes();
    if (edits.length) await fs('cargo-package', root, edits);
  }
  return { code, text };
}
