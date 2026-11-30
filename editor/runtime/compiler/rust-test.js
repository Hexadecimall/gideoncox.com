import { ConsoleStdout, File, OpenFile, wasi as errno } from '../rust/wasi/index.js';
import WASI from '../rust/wasi/wasi.js?v=utf8-argv-1';

const MAX_CAPTURE = 2 * 1024 * 1024;
const decoder = new TextDecoder();
const truncated = new TextEncoder().encode('\n[test output truncated]\n');

function outputFile(write) {
  const fd = new ConsoleStdout(write);
  fd.fd_pwrite = () => ({ ret: errno.ERRNO_SPIPE, nwritten: 0 });
  return fd;
}

/** Implement libtest's panic-abort child process with a fresh instance of the same executable. */
export function runRustTests(module, args, openMounts, terminal, environment = []) {
  const print = bytes => terminal.write(bytes);

  function run(args, env, stdout, stderr, child) {
    const fds = [new OpenFile(new File([])), outputFile(stdout), outputFile(stderr), ...openMounts()];
    const wasi = new WASI(args, env, fds, { debug: false });
    let captured;
    const instance = new WebAssembly.Instance(module, {
      wasi_snapshot_preview1: wasi.wasiImport,
      zed_libtest: {
        spawn_test(name, length, nocapture, bench, lengths) {
          if (child || captured) throw new Error('Unexpected nested Rust test process.');
          const memory = instance.exports.memory;
          const test = decoder.decode(new Uint8Array(memory.buffer, name >>> 0, length >>> 0));
          const environment = [...env, '__RUST_TEST_INVOKE=' + test];
          if (bench) environment.push('__RUST_TEST_BENCH_BENCHMARKS=1');
          captured = [[], []];
          const sizes = [0, 0];
          let clipped = false;
          const collect = stream => bytes => {
            if (clipped) return;
            const room = MAX_CAPTURE - sizes[0] - sizes[1] - truncated.length;
            const size = Math.min(bytes.length, room);
            captured[stream].push(bytes.slice(0, size));
            sizes[stream] += size;
            if (size < bytes.length) {
              captured[stream].push(truncated);
              sizes[stream] += truncated.length;
              clipped = true;
            }
          };
          let code;
          try {
            code = run([args[0]], environment, nocapture ? stdout : collect(0), nocapture ? stderr : collect(1), true);
          } catch (error) {
            // libtest aborts after invoking its panic hook for a failing test.
            if (!(error instanceof WebAssembly.RuntimeError)) throw error;
            code = 1;
          }
          const view = new DataView(memory.buffer);
          view.setUint32(lengths >>> 0, sizes[0], true);
          view.setUint32((lengths >>> 0) + 4, sizes[1], true);
          return code;
        },
        take_output(out, err) {
          if (!captured) throw new Error('No Rust test output is pending.');
          const memory = new Uint8Array(instance.exports.memory.buffer);
          for (const [index, pointer] of [out, err].entries()) {
            let offset = pointer >>> 0;
            for (const bytes of captured[index]) {
              memory.set(bytes, offset);
              offset += bytes.length;
            }
          }
          captured = undefined;
        },
      },
    });
    return wasi.start(instance);
  }

  return run(args, environment, print, print, false);
}
