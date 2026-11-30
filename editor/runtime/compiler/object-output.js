import { File, OpenFile, wasi } from '../rust/wasi/index.js';

// Clang writes small records and then seeks back to patch offsets in the object.
export class ObjectOutput extends OpenFile {
  constructor() {
    super(new File([]));
  }

  fd_write(bytes) {
    const result = this.fd_pwrite(bytes, this.file_pos);
    this.file_pos += BigInt(result.nwritten);
    return result;
  }

  fd_pwrite(bytes, offset) {
    if (offset < 0n) return { ret: wasi.ERRNO_INVAL, nwritten: 0 };
    if (!bytes.length) return { ret: wasi.ERRNO_SUCCESS, nwritten: 0 };
    if (offset + BigInt(bytes.length) > BigInt(Number.MAX_SAFE_INTEGER)) {
      return { ret: wasi.ERRNO_FBIG, nwritten: 0 };
    }
    const start = Number(offset);
    const end = start + bytes.length;
    if (end > this.file.data.length) {
      const current = this.file.data;
      let buffer = current.buffer;
      if (end > buffer.byteLength) {
        const capacity = Math.max(end, 4096, buffer.byteLength * 2);
        let storage;
        try {
          storage = new Uint8Array(capacity);
        } catch (error) {
          if (error instanceof RangeError) return { ret: wasi.ERRNO_NOMEM, nwritten: 0 };
          throw error;
        }
        storage.set(current);
        buffer = storage.buffer;
      }
      this.file.data = new Uint8Array(buffer, 0, end);
    }
    this.file.data.set(bytes, start);
    return { ret: wasi.ERRNO_SUCCESS, nwritten: bytes.length };
  }
}
