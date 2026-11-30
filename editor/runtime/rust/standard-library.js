export const LIBRARY_VERSION = '8c01ceecbc33185846686fa720cb582c702c0ecb5b3a170d99941038d6d94376';
export const TOOLCHAIN = '/toolchain/rust-' + LIBRARY_VERSION.slice(0, 12);
export const SYSROOT = TOOLCHAIN + '/library';

export function unpackStandardLibrary(bytes) {
  const { info, source } = JSON.parse(new TextDecoder().decode(bytes));
  // The UTF-8 JSON includes every source byte plus keys and JSON escaping.
  const storage = new Uint8Array(new SharedArrayBuffer(bytes.byteLength));
  const encoder = new TextEncoder();
  const files = new Map();
  let offset = 0;
  for (const [name, text] of Object.entries(source)) {
    const file = encoder.encode(text);
    storage.set(file, offset);
    files.set(SYSROOT + '/' + name, storage.subarray(offset, offset + file.byteLength));
    offset += file.byteLength;
  }
  return { info, files };
}
