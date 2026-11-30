// WebKit may reserve the maximum up front for shared Wasm memory. Cargo,
// rustc and rust-analyzer can occupy the same browser process.
export function allocateRustMemory(initial) {
  // The shipped modules allow growth to 1 GiB (16,384 Wasm pages).
  let maximum = 16384;
  for (;;) {
    try {
      return new WebAssembly.Memory({ initial, maximum, shared: true });
    } catch (error) {
      if (!(error instanceof RangeError) || maximum === initial) throw error;
      maximum = Math.max(initial, maximum / 2);
    }
  }
}
