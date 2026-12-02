import { Directory, Fd, File, Inode, wasi } from './rust/wasi/index.js';
import { makeStdinReader } from './python/stdin.js';

const MAX_OUTPUT = 2 * 1024 * 1024;

export function placeFile(root, path, file) {
  const parts = path.slice(1).split('/');
  if (!path.startsWith('/') || parts.some(part => !part || part === '..' || part === '.')) {
    throw new Error('Invalid virtual file path.');
  }
  const filename = parts.pop();
  let parent = root;
  for (const part of parts) {
    const dir = parent.contents.get(part) || parent.create_entry_for_path(part, true).entry;
    if (!(dir instanceof Directory)) throw new Error('Conflicting virtual file path.');
    parent = dir;
  }
  parent.contents.set(filename, file);
}

export function writeFile(root, path, data, readonly = false) {
  placeFile(root, path, new File(data, { readonly }));
}

const readOnlyError = () => wasi.ERRNO_BADF;

export class ReadOnlyFile extends File {
  constructor(bytes) {
    super([], { readonly: true });
    // Reads and seeks only need byteLength and slice. Keep the original backing store.
    this.data = bytes;
  }

  path_open(...args) {
    const result = super.path_open(...args);
    if (result.fd_obj) {
      // OpenFile guards writes but also exposes two operations that resize its buffer.
      result.fd_obj.fd_allocate = readOnlyError;
      result.fd_obj.fd_filestat_set_size = readOnlyError;
    }
    return result;
  }
}

export function mountArchive(root, entries) {
  for (const [path, bytes] of entries) placeFile(root, '/' + path, new ReadOnlyFile(bytes));
}

export class TerminalOutput {
  buffer = new Uint8Array(4096);
  length = 0;
  total = 0;
  previous = 0;
  lastFlush = 0;

  flush() {
    if (!this.length) return;
    const chunk = this.buffer.slice(0, this.length);
    this.length = 0;
    this.lastFlush = performance.now();
    postMessage({ chunk }, [chunk.buffer]);
  }

  enqueue(byte) {
    this.buffer[this.length++] = byte;
    if (this.length === this.buffer.length) this.flush();
  }

  write(bytes) {
    this.total += bytes.length;
    if (this.total > MAX_OUTPUT) throw new Error('The program exceeded the terminal output limit.');
    for (const byte of bytes) {
      if (byte === 10 && this.previous !== 13) this.enqueue(13);
      this.enqueue(byte);
      this.previous = byte;
    }
    if (!this.lastFlush || performance.now() - this.lastFlush > 16) this.flush();
  }
}

export class TerminalStdin extends Fd {
  constructor(buffer, output) {
    super();
    this.ino = Inode.issue_ino();
    this.input = makeStdinReader(buffer);
    this.output = output;
  }

  fd_fdstat_get() {
    const fdstat = new wasi.Fdstat(wasi.FILETYPE_CHARACTER_DEVICE, 0);
    fdstat.fs_rights_base = BigInt(wasi.RIGHTS_FD_READ);
    return { ret: wasi.ERRNO_SUCCESS, fdstat };
  }

  fd_filestat_get() {
    return { ret: wasi.ERRNO_SUCCESS, filestat: new wasi.Filestat(this.ino, wasi.FILETYPE_CHARACTER_DEVICE, 0n) };
  }

  fd_seek() { return { ret: wasi.ERRNO_SPIPE, offset: 0n }; }
  fd_tell() { return { ret: wasi.ERRNO_SPIPE, offset: 0n }; }

  fd_read(length) {
    this.output.flush();
    return { ret: 0, data: this.input(length) };
  }
}
