// WebKit may reserve the maximum up front for shared Wasm memory. Compilers and language
// servers can occupy the same browser process.
export function allocateSharedMemory(initial, minimumMaximum = initial) {
  // The shipped modules allow growth to 1 GiB (16,384 Wasm pages).
  let maximum = 16384;
  for (;;) {
    try {
      return new WebAssembly.Memory({ initial, maximum, shared: true });
    } catch (error) {
      if (!(error instanceof RangeError) || maximum === minimumMaximum) throw error;
      maximum = Math.max(minimumMaximum, maximum / 2);
    }
  }
}
