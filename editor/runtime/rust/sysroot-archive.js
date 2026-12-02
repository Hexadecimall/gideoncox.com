import { readTar } from '../tar.js';
import { SYSROOT } from './standard-library.js';

// Pinned output of packaging/zed/rust-sysroot.py. Keep the existing toolchain
// path so buffers opened from the standard library still resolve after an update.
export const ARCHIVE_VERSION = 'f75d40cae82d057e6d948f8ca89daf8ebfb389ac92b7dcddaea0ca61cc94f29c';
const ARCHIVE_BYTES = 17940480;

export async function readStandardLibrary(stream) {
  const storage = new Uint8Array(new SharedArrayBuffer(ARCHIVE_BYTES));
  const reader = stream.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > storage.length - offset) {
        await reader.cancel();
        throw new Error('Rust source archive exceeds its expected size.');
      }
      storage.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== storage.length) throw new Error('Rust source archive is incomplete.');

  const entries = readTar(storage, 'Rust source archive');
  const metadata = entries.get('toolchain.json');
  if (!metadata) throw new Error('Rust source archive is missing its toolchain metadata.');
  const info = JSON.parse(new TextDecoder().decode(metadata.slice()));
  entries.delete('toolchain.json');
  const files = new Map();
  for (const [path, source] of entries) files.set(SYSROOT + '/' + path, source);
  return { info, files };
}
