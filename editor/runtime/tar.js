const decoder = new TextDecoder();

function tarField(bytes, start, length) {
  // Chromium's TextDecoder requires an unshared input. Only copy the header field.
  return decoder.decode(bytes.slice(start, start + length)).split('\0', 1)[0];
}

export function readTar(bytes, name) {
  const files = new Map();
  for (let offset = 0; offset + 512 <= bytes.length;) {
    const filename = tarField(bytes, offset, 100);
    if (!filename) return files;
    const prefix = tarField(bytes, offset + 345, 155);
    const path = prefix ? `${prefix}/${filename}` : filename;
    const size = Number.parseInt(tarField(bytes, offset + 124, 12), 8);
    const type = bytes[offset + 156];
    offset += 512;
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > bytes.length || (type && type !== 48)) {
      throw new Error(`Invalid ${name}.`);
    }
    files.set(path, bytes.subarray(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  throw new Error(`Truncated ${name}.`);
}
