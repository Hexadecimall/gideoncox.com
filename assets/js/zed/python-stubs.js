export const PYRIGHT_VERSION = '1.1.299';
const WORKER_ROOT = '/typeshed-fallback';
const EDITOR_ROOT = '/browser-folders/pyright-' + PYRIGHT_VERSION;
const workerUri = 'file://' + WORKER_ROOT + '/';
const editorUri = 'file://' + EDITOR_ROOT + '/';
const encoder = new TextEncoder();

export function isPythonStubPath(path) {
  return typeof path === 'string' && (path === EDITOR_ROOT || path.startsWith(EDITOR_ROOT + '/'));
}

// Pyright's bundled filesystem is rooted at /typeshed-fallback. Keep its
// locations and workspace edits in the same namespace as Zed's file handles.
export function translateStubUris(value, toEditor) {
  if (!value || typeof value !== 'object') return;
  const from = toEditor ? workerUri : editorUri;
  const to = toEditor ? editorUri : workerUri;
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (typeof item === 'string' && (key === 'uri' || key.endsWith('Uri')) && item.startsWith(from)) {
      value[key] = to + item.slice(from.length);
    } else if (typeof item === 'object') {
      translateStubUris(item, toEditor);
      // WorkspaceEdit.changes uses document URIs as keys.
      if (key.startsWith(from)) {
        delete value[key];
        value[to + key.slice(from.length)] = item;
      }
    }
  }
}

export class PythonStubs {
  constructor(load) {
    this.load = load;
  }

  async index() {
    if (!this.pending) {
      this.pending = this.load().then(files => {
        const entries = new Map();
        const directory = path => {
          if (!entries.has(path)) entries.set(path, { children: new Set(), inode: entries.size + 1 });
          return entries.get(path);
        };
        for (const [source, text] of Object.entries(files)) {
          if (!source.startsWith(WORKER_ROOT + '/stdlib/')) continue;
          let parent = EDITOR_ROOT;
          for (const part of source.slice(WORKER_ROOT.length + 1).split('/')) {
            const child = parent + '/' + part;
            directory(parent).children.add(child);
            parent = child;
          }
          entries.set(parent, { text, inode: entries.size + 1 });
        }
        return entries;
      }).catch(error => { this.pending = undefined; throw error; });
    }
    return this.pending;
  }

  async fs(operation, { path }) {
    if (!['metadata', 'canonicalize', 'read_dir', 'read'].includes(operation)) {
      throw new Error('Python standard library stubs are read-only.');
    }
    const directoryOnly = path.endsWith('/');
    const name = directoryOnly ? path.slice(0, -1) : path;
    const entry = (await this.index()).get(name);
    if (!entry || (directoryOnly && !entry.children)) {
      if (operation === 'metadata') return null;
      throw new Error('Python stub path does not exist.');
    }
    if (operation === 'canonicalize') return name;
    if (operation === 'read_dir' && entry.children) return [...entry.children];
    if (operation === 'read' && !entry.children) return encoder.encode(entry.text);
    if (operation !== 'metadata') throw new Error('Incorrect file type for Python stub path.');
    entry.size ??= entry.children ? 0 : encoder.encode(entry.text).byteLength;
    return { inode: entry.inode, len: entry.size, is_dir: Boolean(entry.children), mtime_secs: 1, mtime_nanos: 0,
      is_symlink: false, is_fifo: false, is_executable: false, is_writable: false };
  }
}
