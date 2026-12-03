import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { browserRustProject } from '../editor/runtime/rust/project.js';
import { ClangObjectCache } from '../editor/runtime/compiler/clang-cache.js';
import { ObjectOutput } from '../editor/runtime/compiler/object-output.js';
import { mountArchive, writeFile as writeWasiFile } from '../editor/runtime/terminal-wasi.js';
import { Directory, wasi } from '../editor/runtime/rust/wasi/index.js';
import { WorkerHost } from './fixtures/zed-worker-host.mjs';

const worker = new URL('../editor/runtime/compiler/worker.js', import.meta.url);
const encoder = new TextEncoder();
const cwd = '/home/web/compiler-test';
let job = 0;

test('Clang terminal links preserve text and translate byte columns across split UTF-8 writes', async () => {
  const { clangTerminal } = await import('../editor/runtime/compiler/clang-terminal.js');
  const path = cwd + '/space #雪/foo.h';
  const source = 'int value;\nint a = /*雪*/ bad;\n';
  const bytes = [];
  const stderr = clangTerminal({ write: chunk => bytes.push(...chunk) }, [[path, encoder.encode(source)]]);
  const line = `In file included from ${path}:1:\n${path}:2:17: error: unknown name\n/sdk/file.h:2:3: note: external\n`;
  for (const byte of encoder.encode(line)) stderr.write(Uint8Array.of(byte));
  stderr.finish();
  const actual = new TextDecoder().decode(Uint8Array.from(bytes));
  assert.ok(actual.includes('/space%20%23%E9%9B%AA/foo.h:2:15\x1b\\'));
  assert.equal(actual.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, ''), line);
  assert.ok(actual.includes('/space%20%23%E9%9B%AA/foo.h:1:1\x1b\\'));
  assert.equal(actual.split('file://').length, 3);
});

test('Clang can append and patch a seekable object without copying its prefix on each write', () => {
  const output = new ObjectOutput();
  let copied = 0;
  const record = Uint8Array.of(1, 2, 3);
  for (let i = 0; i < 10000; ++i) {
    const before = output.file.data;
    assert.equal(output.fd_write(record).nwritten, 3);
    if (before.buffer !== output.file.data.buffer) copied += before.length;
  }
  assert.ok(copied < 2 * output.file.data.length);
  assert.equal(output.fd_pwrite(Uint8Array.of(9), 1n).nwritten, 1);
  assert.equal(output.fd_tell().offset, 30000n);
  assert.equal(output.fd_seek(8n, wasi.WHENCE_END).offset, 30008n);
  output.fd_write(Uint8Array.of(7));
  assert.equal(output.file.size, 30009n);
  assert.deepEqual([...output.file.data.subarray(0, 6)], [1, 9, 3, 1, 2, 3]);
  assert.deepEqual([...output.file.data.subarray(30000)], [0, 0, 0, 0, 0, 0, 0, 0, 7]);
  assert.equal(output.fd_pwrite(record, -1n).ret, wasi.ERRNO_INVAL);
  assert.equal(output.fd_pwrite(record, 2n ** 60n).ret, wasi.ERRNO_FBIG);
  output.fd_pwrite(new Uint8Array(), 40000n);
  assert.equal(output.file.size, 30009n);
});

test('SDK mounts borrow exact archive slices and keep read handles immutable', () => {
  const root = new Directory(new Map());
  const archive = Uint8Array.of(90, 11, 12, 13, 91);
  const header = archive.subarray(1, 4);
  mountArchive(root, [['include/value.h', header]]);
  const file = root.contents.get('include').contents.get('value.h');
  assert.equal(file.data, header);
  const handle = file.path_open(0, BigInt(wasi.RIGHTS_FD_READ), 0).fd_obj;
  assert.deepEqual(handle.fd_read(16).data, Uint8Array.of(11, 12, 13));
  assert.equal(handle.fd_allocate(0n, 9n), wasi.ERRNO_BADF);
  assert.equal(handle.fd_filestat_set_size(1n), wasi.ERRNO_BADF);
  assert.equal(handle.fd_pwrite(Uint8Array.of(0), 0n).ret, wasi.ERRNO_BADF);
  assert.equal(file.path_open(wasi.OFLAGS_TRUNC, 0n, 0).ret, wasi.ERRNO_PERM);
  assert.equal(file.path_open(0, BigInt(wasi.RIGHTS_FD_WRITE), 0).ret, wasi.ERRNO_PERM);
  writeWasiFile(root, '/source', header);
  root.contents.get('source').data.fill(0);
  assert.deepEqual(archive, Uint8Array.of(90, 11, 12, 13, 91));
});

test('Clang tracks nested include reads and bypasses objects that depend on realtime', () => {
  const files = ['/app/main.c', '/app/include/value.h', '/app/unused.h']
    .map(path => [path, encoder.encode(path)]);
  const cache = new ClangObjectCache(undefined, files, 'test');
  const root = new Directory(new Map());
  for (const [path, bytes] of files) writeWasiFile(root, path, bytes);
  cache.observe(root);
  cache.begin('/app/main.c', []);
  const rootFd = root.path_open().fd_obj;
  const include = rootFd.path_open(0, 'app/include', 0, 0n, 0n, 0).fd_obj;
  assert.equal(include.path_filestat_get(0, 'value.h').ret, wasi.ERRNO_SUCCESS);
  assert.deepEqual([...cache.reads], ['/app/main.c', '/app/include/value.h']);

  const imports = { clock_time_get: id => id, random_get: () => 0 };
  cache.observeSystemCalls(imports);
  assert.equal(imports.clock_time_get(1), 1);
  assert.equal(cache.volatile, false);
  assert.equal(imports.clock_time_get(0), 0);
  assert.equal(cache.volatile, true);
  cache.begin('/app/main.c', []);
  imports.random_get();
  assert.equal(cache.volatile, true);
});

test('a linked WASI program tracks every translation unit and skips volatile builds', async () => {
  const paths = ['/app/main.cpp', '/app/value.c', '/app/value.h'];
  const cache = new ClangObjectCache(undefined, paths.map(path => [path, encoder.encode(path)]), 'sdk');
  cache.lookup = async () => undefined;
  let saved;
  cache.save = async () => { saved = { key: cache.key, paths: [...cache.reads] }; };
  const plan = { sources: paths.slice(0, 2), usesCpp: true };
  await cache.lookupProgram('/app', plan, 'lld');
  cache.begin(paths[0], []);
  cache.reads.add(paths[2]);
  cache.finishTranslationUnit(false);
  cache.begin(paths[1], []);
  cache.finishTranslationUnit(false);
  await cache.saveProgram(Uint8Array.of(1));
  assert.deepEqual(saved.paths, [paths[0], paths[2], paths[1]]);

  for (const [clock, warning] of [[true, false], [false, true]]) {
    saved = undefined;
    await cache.lookupProgram('/app', plan, 'lld');
    cache.begin(paths[0], []);
    cache.volatile = clock;
    cache.finishTranslationUnit(warning);
    cache.begin(paths[1], []);
    cache.finishTranslationUnit(false);
    await cache.saveProgram(Uint8Array.of(1));
    assert.equal(saved, undefined);
  }
});

async function run({ command = 'browser-cc', target = 'wasi', script, files, programArgs, cargoDirectory, environment, registry, prepare = false,
  binary, scriptArgument, workingDirectory = cwd }) {
  const handler = new EventTarget();
  handler.close = () => {};
  globalThis.self = handler;
  globalThis.Worker = WorkerHost;
  globalThis.addEventListener = handler.addEventListener.bind(handler);
  globalThis.removeEventListener = handler.removeEventListener.bind(handler);
  const fetched = new Map();
  globalThis.fetch = async location => {
    const asset = new URL(location);
    asset.search = '';
    const name = asset.pathname.split('/').pop();
    fetched.set(name, (fetched.get(name) ?? 0) + 1);
    if (asset.protocol === 'https:') {
      const data = registry?.get(asset.href);
      return data ? new Response(data) : new Response(null, { status: 404 });
    }
    return new Response(await readFile(asset));
  };
  const stdout = new TextDecoder();
  let output = '';
  let artifact;
  let artifactOutput;
  let buildOutput;
  let cargoDiagnostics;
  let cargoArtifacts;
  let lockfile;
  let manifestEdit;
  const result = new Promise((resolve, reject) => {
    globalThis.postMessage = message => {
      if (message.chunk) output += stdout.decode(message.chunk, { stream: true });
      if (message.artifact) {
        artifact = message.artifact;
        artifactOutput = output;
      }
      if (message.cargoManifests) manifestEdit = message;
      if (message.cargoLockfile) lockfile = message.cargoLockfile;
      if (message.buildOutput) buildOutput = message.buildOutput;
      if (message.cargoDiagnostics) cargoDiagnostics = message.cargoDiagnostics;
      if (message.cargoArtifacts) cargoArtifacts = message.cargoArtifacts;
      if (message.error) reject(new Error(message.error + '\n' + output));
      if (message.code !== undefined) {
        resolve({ code: message.code, ranProgram: message.ranProgram, output: output + stdout.decode(),
          artifact, artifactOutput, fetched, buildOutput, cargoDiagnostics, cargoArtifacts, lockfile, manifestEdit });
      }
    };
  });
  await import(`${worker.href}?run=${++job}`);
  if (prepare) handler.dispatchEvent(new MessageEvent('message', { data: { type: 'prepare-clang', target } }));
  handler.dispatchEvent(new MessageEvent('message', { data: {
    root: cwd, cwd: workingDirectory, command, target, script: script === undefined ? undefined : `${cwd}/${script}`, programArgs, cargoDirectory, environment, binary, scriptArgument,
    files: Object.entries(files).map(([name, contents]) => [
      `${cwd}/${name}`, typeof contents === 'string' ? encoder.encode(contents) : contents,
    ]),
  } }));
  return result;
}

test('the shipped browser toolchains compile, link, report diagnostics, and run', async () => {
  const c = await run({ script: 'main.c', prepare: true, files: {
    '.zed/browser-build.json': JSON.stringify({ args: ['unused'] }),
    'main.c': '#include <stdio.h>\n#include "math_test.h"\nint main(int argc, char **argv) { printf("C: %d\\n", twice(21)); return argc == 1 ? 0 : 1; }',
    'include/math_test.h': 'int twice(int value);',
    'lib/math_test.c': '#include "math_test.h"\nint twice(int value) { return value * 2; }',
  }, programArgs: [] });
  assert.equal(c.code, 0, c.output);
  assert.equal(c.ranProgram, true);
  assert.match(c.output, /C: 42/);
  assert.equal(c.fetched.get('clang.wasm.gz'), 1);
  assert.equal(c.fetched.get('lld.wasm.gz'), 1);
  assert.equal(c.fetched.get('wasi-sdk.tar.gz'), 1);

  const cpp = await run({ script: 'main.cpp', files: {
    '.zed/browser-build.json': JSON.stringify({ args: ['unused'] }),
    'main.cpp': `#include <iostream>
#include <vector>
int twice(int);
int main(int argc, char **argv) {
    std::vector<int> v{21};
    std::cout << twice(v.at(0)) << "\\n";
    for (int i = 0; i < argc; ++i) std::cout << '[' << argv[i] << "]\\n";
    return 23;
}`,
    'math_test.cpp': 'int twice(int value) { return value * 2; }',
  }, programArgs: ['--mode', 'two words', '', '雪'] });
  assert.equal(cpp.code, 23, cpp.output);
  assert.equal(cpp.ranProgram, true);
  assert.match(cpp.output, /\r\n42\r\n/);
  assert.match(cpp.output, /\[main\.cpp\]\r\n\[--mode\]\r\n\[two words\]\r\n\[\]\r\n\[雪\]\r\n/);

  const broken = await run({ script: 'broken.c', files: {
    'broken.c': 'int main(void) { return missing_name; }',
  } });
  assert.equal(broken.code, 1);
  assert.equal(broken.ranProgram, undefined);
  const source = cwd + '/broken.c:1:25';
  assert.ok(broken.output.includes(`\x1b]8;;file://${source}\x1b\\${source}\x1b]8;;\x1b\\: error:`), broken.output);
  assert.match(broken.output, /use of undeclared identifier 'missing_name'/);

  const zig = await run({ command: 'browser-zig', script: 'main.zig', files: {
    '.zed/browser-build.json': JSON.stringify({ args: ['Zig 42\n'] }),
    'main.zig': `const std = @import("std");
pub fn main(init: std.process.Init) !void {
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    try std.Io.File.stdout().writeStreamingAll(init.io, args[1]);
}`,
  } });
  assert.equal(zig.code, 0, zig.output);
  assert.equal(zig.ranProgram, true);
  assert.match(zig.output, /Zig 42/);

  const linux = await run({ target: 'linux-x86_64', script: 'main.cpp', files: {
    'main.cpp': 'extern "C" int twice(int); int main() { return twice(21); }',
    'lib/math_test.c': 'int twice(int value) { return value * 2; }',
  } });
  assert.equal(linux.code, 0, linux.output);
  assert.equal(linux.ranProgram, undefined);
  const elf = new DataView(linux.artifact.buffer);
  assert.equal(elf.getUint32(0), 0x7f454c46);
  assert.equal(elf.getUint8(4), 2); // ELFCLASS64
  assert.equal(elf.getUint16(16, true), 2); // ET_EXEC
  assert.equal(elf.getUint16(18, true), 62); // EM_X86_64
  assert.notEqual(elf.getBigUint64(24, true), 0n);
});

test('browser builds reject non-string arguments before starting the toolchain', async () => {
  await assert.rejects(run({ script: 'invalid-args.c', files: {
    'invalid-args.c': 'int main(void) { return 0; }',
    '.zed/browser-build.json': '{"args":["--count",3]}',
  } }), /"args".*must be an array of strings/);
});

test('Clang applies project language standards and macros to both WASI and native builds', async () => {
  const files = {
    '.zed/browser-build.json': JSON.stringify({
      cStandard: 'c23', cppStandard: 'c++23', defines: ['ENABLED', 'LABEL="mixed build"', 'SIZE=42'],
    }),
    'helper.c': `static_assert(__STDC_VERSION__ >= 202311L);
int size(void) { return ENABLED ? SIZE : 0; }`,
    'main.cpp': `#include <iostream>
static_assert(__cplusplus >= 202302L);
extern "C" int size(void);
int main() { std::cout << LABEL << ' ' << size(); }`,
  };
  const wasi = await run({ script: 'main.cpp', files });
  assert.equal(wasi.code, 0, wasi.output);
  assert.equal(wasi.ranProgram, true);
  assert.match(wasi.output, /mixed build 42/);

  const native = await run({ target: 'linux-x86_64-static', script: 'main.cpp', files });
  assert.equal(native.code, 0, native.output);
  assert.ok(native.artifact?.length);
  assert.equal(new DataView(native.artifact.buffer).getUint16(18, true), 62); // EM_X86_64
});

test('Clang rejects invalid project standard and macro options', async () => {
  for (const [settings, error] of [
    [{ cStandard: false }, /"cStandard".*Clang language standard/],
    [{ cppStandard: 'c++23 -O3' }, /"cppStandard".*Clang language standard/],
    [{ defines: ['-DDEBUG'] }, /"defines".*macro names/],
  ]) {
    await assert.rejects(run({ script: 'main.c', files: {
      '.zed/browser-build.json': JSON.stringify(settings),
      'main.c': 'int main(void) { return 0; }',
    } }), error);
  }
});

test('Clippy reads native project lint configuration and returns source diagnostics for a Rust file', async () => {
  const result = await run({ command: 'browser-rust', target: 'clippy', script: 'main.rs', files: {
    'main.rs': 'fn main() { let blocked_name = true; println!("{}", blocked_name); }',
    '.clippy.toml': 'disallowed-names = ["blocked_name"]',
  } });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.ranProgram, undefined);
  assert.ok(result.fetched.has('clippy-driver.wasm.gz'));
  assert.equal(result.fetched.has('rustc.wasm.gz'), false);
  assert.match(result.output, /use of a disallowed\/placeholder name `blocked_name`/);
  assert.ok(result.cargoDiagnostics[0].items.some(item => item.code === 'clippy::disallowed_names' && item.severity === 2));
  const saved = await run({ command: 'browser-rust', target: 'clippy', script: 'main.rs',
    programArgs: ['--workspace', '--all-targets', '--', '-Dclippy::bool_comparison'],
    files: { 'main.rs': 'fn ready() -> bool { true } fn main() { assert!(ready() == true); }' },
  });
  assert.ok(saved.code > 0);
  assert.ok(saved.cargoDiagnostics[0].items.some(item => item.code === 'clippy::bool_comparison' && item.severity === 1));
});

test('terminal Clippy selects workspace members and applies lint levels to integration tests', async () => {
  const options = { command: 'browser-rust', target: 'clippy', script: 'Cargo.toml', cargoDirectory: cwd, files: {
    'Cargo.toml': '[workspace]\nmembers=["clean","flagged"]\nresolver="2"\n',
    'clean/Cargo.toml': '[package]\nname="clean"\nversion="0.1.0"\nedition="2021"',
    'clean/src/lib.rs': 'pub fn ready() -> bool { true }',
    'flagged/Cargo.toml': '[package]\nname="flagged"\nversion="0.1.0"\nedition="2021"',
    'flagged/src/lib.rs': 'pub fn ready() -> bool { true }',
    'flagged/tests/status.rs': '#[test] fn status() { assert!(flagged::ready() == true); }',
  } };
  const clean = await run({ ...options, programArgs: ['-p', 'clean', '--all-targets', '--', '-D', 'warnings'] });
  assert.equal(clean.code, 0, clean.output);
  assert.deepEqual(clean.cargoDiagnostics, []);
  const denied = await run({ ...options, programArgs: ['--workspace', '--all-targets', '--', '-Dclippy::bool_comparison'] });
  assert.equal(denied.code, 101, denied.output);
  assert.match(denied.output, /equality checks against true/);
  const file = denied.cargoDiagnostics.find(file => file.path.endsWith('/flagged/tests/status.rs'));
  assert.ok(file?.items.some(item => item.code === 'clippy::bool_comparison' && item.severity === 1));
  const allowed = await run({ ...options, programArgs: ['-pflagged', '--test', 'status', '--', '--allow=clippy::bool_comparison'] });
  assert.equal(allowed.code, 0, allowed.output);
  assert.deepEqual(allowed.cargoDiagnostics, []);
  const saved = await run({ ...options, cargoDirectory: undefined, script: 'clean/src/lib.rs',
    programArgs: ['--workspace', '--all-targets', '--', '-Dclippy::bool_comparison'] });
  assert.equal(saved.code, 101, saved.output);
  assert.deepEqual(saved.cargoDiagnostics, denied.cargoDiagnostics);
  const help = await run({ ...options, programArgs: ['--help'] });
  assert.match(help.output, /Usage: cargo clippy/);
  assert.equal(help.cargoDiagnostics, undefined);
  assert.equal(help.fetched.has('clippy-driver.wasm.gz'), false);
});

test('Clippy respects a Cargo library manifest and fails when the package denies a lint', async () => {
  const result = await run({ command: 'browser-rust', target: 'clippy', script: 'src/lib.rs', files: {
    'Cargo.toml': '[package]\nname = "test-clippy"\nversion = "0.1.0"\nedition = "2021"\n'
      + '[dependencies]\nhelper = { path = "helper" }\n'
      + '[lints.clippy]\nbool_comparison = "deny"\n',
    'build.rs': 'fn main() { println!("cargo:rustc-env=CLIPPY_TEST_VALUE=enabled"); }',
    'src/lib.rs': 'pub fn is_set(flag: bool) -> bool { helper::identity(flag) == true'
      + ' && env!("CLIPPY_TEST_VALUE") == "enabled" }',
    'helper/Cargo.toml': '[package]\nname = "helper"\nversion = "0.1.0"\nedition = "2021"\n',
    'helper/src/lib.rs': 'pub fn identity(flag: bool) -> bool { flag }',
  } });
  assert.equal(result.code, 101, result.output);
  assert.equal(result.ranProgram, undefined);
  assert.ok(result.fetched.has('clippy-driver.wasm.gz'));
  assert.equal(result.fetched.has('rustc.wasm.gz'), false);
  assert.ok(result.fetched.has('rust-host-sysroot.tar.gz'));
  assert.match(result.output, /equality checks against true are unnecessary/);
  const [diagnostics] = result.cargoDiagnostics;
  assert.equal(diagnostics.path, `${cwd}/src/lib.rs`);
  assert.ok(diagnostics.items.some(item => item.code === 'clippy::bool_comparison' && item.severity === 1));
  assert.ok(diagnostics.items.some(item => item.fixes?.some(fix =>
    fix.files.some(file => file.edits.some(edit => edit.newText === 'helper::identity(flag)')))));
});

test('the browser cross-compiles and statically links C and C++ with Linux standard libraries', async context => {
  const target = 'linux-x86_64-static';
  const helper = '#include <string.h>\nint score(const char *value) { return strlen(value) * 14; }';
  const c = await run({ target, script: 'main.c', files: {
    'main.c': '#include <stdio.h>\nint score(const char *);\nint main(int argc, char **argv) {'
      + ' printf("C: %d\\n", score(argc > 1 ? argv[1] : "Zed")); return 7; }',
    'src/helper.c': helper,
  } });
  assert.equal(c.fetched.has('linux-x86_64-cxx.tar.gz'), false);

  const cpp = await run({ target, script: 'main.cpp', files: {
    'main.cpp': `#include <iostream>
#include <stdexcept>
#include <vector>
extern "C" int score(const char *);
int main(int argc, char **argv) {
    const std::vector<int> values{score(argc > 1 ? argv[1] : "Zed")};
    try {
        std::cout << "C++: " << values.at(0) << "\\n";
        throw std::runtime_error("unwound");
    } catch (const std::exception &error) {
        std::cout << error.what() << "\\n";
    }
    return 23;
}`,
    'src/helper.c': helper,
  } });
  assert.equal(cpp.fetched.has('linux-x86_64-cxx.tar.gz'), true);

  for (const build of [c, cpp]) {
    assert.equal(build.code, 0, build.output);
    assert.match(build.artifactOutput, /Linking\r\n/);
    assert.equal(build.fetched.has('linux-x86_64-sdk.tar.gz'), true);
    assert.equal(build.fetched.has('wasi-sdk.tar.gz'), false);
    assert.equal(build.ranProgram, undefined);
    const elf = new DataView(build.artifact.buffer, build.artifact.byteOffset, build.artifact.length);
    assert.equal(elf.getUint32(0), 0x7f454c46);
    assert.equal(elf.getUint8(4), 2);
    assert.equal(elf.getUint16(16, true), 2);
    assert.equal(elf.getUint16(18, true), 62);
    assert.notEqual(elf.getBigUint64(24, true), 0n);
    const headerOffset = Number(elf.getBigUint64(32, true));
    const headerSize = elf.getUint16(54, true);
    const headers = Array.from({ length: elf.getUint16(56, true) },
      (_, index) => elf.getUint32(headerOffset + headerSize * index, true));
    assert.ok(headers.includes(1)); // PT_LOAD
    assert.equal(headers.includes(2), false); // PT_DYNAMIC
    assert.equal(headers.includes(3), false); // PT_INTERP
  }

  if (process.platform === 'linux' && process.arch === 'x64') {
    const directory = await mkdtemp(join(tmpdir(), 'zed-linux-static-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    for (const [name, build, exit, expected] of [
      ['c', c, 7, 'C: 42\n'], ['cpp', cpp, 23, 'C++: 42\nunwound\n'],
    ]) {
      const binary = join(directory, name);
      await writeFile(binary, build.artifact, { mode: 0o700 });
      const result = spawnSync(binary, ['Zed'], { encoding: 'utf8', timeout: 5000 });
      assert.equal(result.error, undefined);
      assert.equal(result.status, exit, result.stderr);
      assert.equal(result.stdout, expected);
    }
  }
});

test('C builds link only the project archives selected for their target', async () => {
  // Archive containing a WASI object compiled from int library_answer(void) { return 42; }.
  const archive = Buffer.from(
    'ITxhcmNoPgovICAgICAgICAgICAgICAgMCAgICAgICAgICAgMCAgICAgMCAgICAgMCAgICAgICAyNCAgICAgICAgYAoAAAABAAAAXGxpYnJhcnlfYW5zd2VyAABhbnN3ZXIuby8gICAgICAgMCAgICAgICAgICAgMCAgICAgMCAgICAgNjQ0ICAgICAzMTYgICAgICAgYAoAYXNtAQAAAAGFgICAAAFgAAF/ApiAgIAAAQNlbnYPX19saW5lYXJfbWVtb3J5AgAAA4KAgIAAAQAKhoCAgAABBABBKgsAooCAgAAHbGlua2luZwIIk4CAgAABAAQADmxpYnJhcnlfYW5zd2VyAK+AgIAACXByb2R1Y2VycwEMcHJvY2Vzc2VkLWJ5AQ5Ib21lYnJldyBjbGFuZwYyMi4xLjgAlIGAgAAPdGFyZ2V0X2ZlYXR1cmVzCCsLYnVsay1tZW1vcnkrD2J1bGstbWVtb3J5LW9wdCsWY2FsbC1pbmRpcmVjdC1vdmVybG9uZysKbXVsdGl2YWx1ZSsPbXV0YWJsZS1nbG9iYWxzKxNub250cmFwcGluZy1mcHRvaW50Kw9yZWZlcmVuY2UtdHlwZXMrCHNpZ24tZXh0',
    'base64',
  );
  const files = {
    'main.c': '#include <stdio.h>\nint library_answer(void);\n'
      + 'int main(void) { printf("%d\\n", library_answer()); return 7; }',
    'lib/libanswer.a': archive,
    '.zed/browser-build.json': JSON.stringify({
      libraries: { wasi: ['lib/libanswer.a'], 'linux-x86_64-static': ['native/libanswer.a'] },
    }),
  };
  const result = await run({ script: 'main.c', files });
  assert.equal(result.code, 7, result.output);
  assert.equal(result.ranProgram, true);
  assert.match(result.output, /\b42\r\n/);
  await assert.rejects(run({ target: 'linux-x86_64-static', script: 'main.c', files }),
    /Library not found in the project: native\/libanswer\.a/);
});

test('standalone Rust still builds with the bundled rustc', async () => {
  const standalone = await run({ command: 'browser-rust', script: 'standalone.rs', files: {
    'standalone.rs': 'fn main() { println!("standalone rustc"); }',
  } });
  assert.equal(standalone.code, 0, standalone.output);
  assert.equal(standalone.ranProgram, true);
  assert.match(standalone.output, /standalone rustc/);
  assert.deepEqual(standalone.cargoDiagnostics, []);
});

test('standalone rustc publishes errors and fixes from sibling modules', async () => {
  const result = await run({ command: 'browser-rust', script: 'main.rs', files: {
    'main.rs': 'mod helper; fn main() { helper::run(); }',
    'helper.rs': 'pub fn run() { let unused = "雪"; let _: bool = 4; }',
  } });
  assert.equal(result.code, 1);
  assert.match(result.output, /mismatched types/);
  assert.doesNotMatch(result.output, /"\$message_type"/);
  const [file] = result.cargoDiagnostics;
  assert.equal(file.path, cwd + '/helper.rs');
  const error = file.items.find(item => item.code === 'E0308');
  assert.equal(error.severity, 1);
  assert.equal(error.range.start.character, 'pub fn run() { let unused = "雪"; let _: bool = '.length);

  const warning = await run({ command: 'browser-rust', script: 'main.rs', files: {
    'main.rs': 'fn main() { let mut value = 1; println!("{value}"); }',
  } });
  assert.equal(warning.code, 0);
  const item = warning.cargoDiagnostics[0].items.find(item => item.code === 'unused_mut');
  assert.equal(item.severity, 2);
  assert.ok(item.fixes.some(fix => fix.files[0].edits.some(edit => edit.newText === '')));
});

test('Cargo Build compiles a library workspace from its manifest without running a binary', async () => {
  const files = {
    'Cargo.toml': '[workspace]\nmembers = ["math"]\nresolver = "2"\n',
    'math/Cargo.toml': '[package]\nname = "math"\nversion = "0.1.0"\nedition = "2021"\n',
    'math/src/lib.rs': 'pub fn double(x: i32) -> i32 { x * 2 }',
  };
  const build = await run({ command: 'browser-rust', target: 'cargo-build', script: 'Cargo.toml', files });
  assert.equal(build.code, 0, build.output);
  assert.ok(build.buildOutput.manifests.includes('math/Cargo.toml'));
  assert.equal(build.cargoArtifacts.workspace, '');
  const library = new Map(build.cargoArtifacts.files).get('wasm32-wasip1/debug/libmath.rlib');
  assert.equal(new TextDecoder().decode(library.subarray(0, 8)), '!<arch>\n');
  assert.ok(!build.ranProgram);
  assert.equal(build.lockfile.path, 'Cargo.lock');
  assert.match(new TextDecoder().decode(build.lockfile.bytes), /name = "math"/);
  const invalid = await run({ command: 'browser-rust', target: 'cargo-build', script: 'math/src/lib.rs',
    files: { ...files, 'math/src/lib.rs': 'pub fn double(x: i32) -> i32 { missing(x) }' } });
  assert.notEqual(invalid.code, 0);
  assert.equal(invalid.cargoArtifacts, undefined);
  assert.match(invalid.output, /cannot find function/);
  assert.equal(invalid.lockfile.path, 'Cargo.lock');
  const again = await run({ command: 'browser-rust', target: 'cargo-build', script: 'math/src/lib.rs',
    files: { ...files, 'Cargo.lock': build.lockfile.bytes } });
  assert.equal(again.code, 0, again.output);
  assert.equal(again.lockfile, undefined);
});

test('Ark executes a saved WASI command from its working directory without downloading a compiler', async () => {
  const build = await run({ command: 'browser-rust', target: 'cargo-build', script: 'Cargo.toml', files: {
    'Cargo.toml': '[package]\nname="reader"\nversion="0.1.0"\nedition="2021"\n',
    'src/main.rs': 'fn main() { println!("{:?} {}", std::env::args().collect::<Vec<_>>(), '
      + 'std::fs::read_to_string("note.txt").unwrap()); std::process::exit(27); }',
  } });
  assert.equal(build.code, 0, build.output);
  const [name, binary] = build.cargoArtifacts.files.find(([path]) => path.endsWith('/reader.wasm'));
  const script = 'target/' + name;
  const options = { command: 'browser-wasi', script, scriptArgument: '../' + script, workingDirectory: cwd + '/src',
    programArgs: ['two words', ''], files: { 'src/note.txt': 'current directory' } };
  const result = await run({ ...options, binary });
  assert.equal(result.code, 27, result.output);
  assert.ok(result.ranProgram);
  assert.ok(result.output.includes(JSON.stringify([options.scriptArgument, 'two words', '']).replaceAll(',', ', ') + ' current directory'));
  assert.equal(result.fetched.size, 0);
  await assert.rejects(run({ ...options, binary: Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0) }), /WASI command with a _start/);
});

test('Cargo rustc selects a workspace target and forwards compiler flags only to that target', async () => {
  const job = { command: 'browser-rust', target: 'cargo-rustc', script: 'Cargo.toml', files: {
    'Cargo.toml': '[workspace]\nmembers=["app","lib"]\nresolver="2"',
    'lib/Cargo.toml': '[package]\nname="numbers"\nversion="0.1.0"\nedition="2021"',
    'lib/src/lib.rs': '#[cfg(browser_flag)] compile_error!("flag leaked to dependency"); pub fn value()->u32{42}',
    'app/Cargo.toml': '[package]\nname="app"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nnumbers={path="../lib"}',
    'app/src/main.rs': '#[cfg(not(browser_flag))] compile_error!("flag missing"); fn main(){println!("{}",numbers::value());}',
  } };
  const args = ['-p', 'app', '--bin', 'app'];
  const compiled = await run({ ...job, programArgs: [...args, '--', '--cfg', 'browser_flag', '--emit=asm,llvm-ir,mir=custom.mir'] });
  assert.equal(compiled.code, 0, compiled.output);
  const binary = new Map(compiled.cargoArtifacts.files).get('wasm32-wasip1/debug/app.wasm');
  assert.ok(binary instanceof Uint8Array);
  assert.equal(compiled.cargoArtifacts.named[0][0], 'custom.mir');
  assert.match(new TextDecoder().decode(compiled.cargoArtifacts.named[0][1]), /fn main/);
  for (const ext of ['s', 'll']) {
    assert.ok(compiled.cargoArtifacts.files.some(([path, bytes]) => path.endsWith('.' + ext) && bytes.length));
  }
  const result = await run({ command: 'browser-wasi', target: 'wasi-command', script: 'app.wasm',
    files: {}, binary, scriptArgument: './app.wasm' });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /42/);
  const missing = await run({ ...job, programArgs: args });
  assert.equal(missing.code, 101, missing.output);
  assert.match(missing.output, /flag missing/);
  assert.ok(missing.cargoDiagnostics.some(file => file.path.endsWith('/app/src/main.rs')
    && file.items.some(item => item.severity === 1 && item.message.includes('flag missing'))));
  const query = await run({ ...job, programArgs: [...args, '--print', 'cfg'] });
  assert.equal(query.code, 0, query.output);
  assert.match(query.output, /target_arch="wasm32"/);
  const bad = await run({ ...job, target: 'cargo-check', programArgs: ['-p', 'absent'] });
  assert.equal(bad.code, 101, bad.output);
  assert.equal(bad.fetched.has('rustc.wasm.gz'), false);
  assert.equal(bad.fetched.has('rust-sysroot.tar.gz'), false);
});

test('packaged Cargo queries reproduce the installed WASI compiler output', () => {
  const script = new URL('../packaging/zed/pack-cargo-queries.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(script), '--check'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('Cargo tree resolves features, inverse dependencies, targets, and the workspace lockfile', async () => {
  const manifest = name => `[package]\nname="${name}"\nversion="0.1.0"\nedition="2021"\n`;
  const files = {
    'Cargo.toml': '[workspace]\nmembers=["app", "widget", "native"]\nresolver="2"',
    'app/Cargo.toml': manifest('app') + '[dependencies]\nwidget={path="../widget",features=["extra"]}\n'
      + `[target.'cfg(windows)'.dependencies]\nnative={path="../native"}`,
    'widget/Cargo.toml': manifest('widget') + '[features]\nextra=[]',
    'native/Cargo.toml': manifest('native'),
    'app/src/lib.rs': '', 'widget/src/lib.rs': '', 'native/src/lib.rs': '',
  };
  const job = { command: 'browser-rust', target: 'cargo-tree', script: 'app/Cargo.toml', files };
  const tree = await run(job);
  assert.equal(tree.code, 0, tree.output);
  assert.match(tree.output, /app v0\.1\.0[\s\S]*widget v0\.1\.0/);
  assert.doesNotMatch(tree.output, /native v0\.1\.0/);
  assert.ok(!tree.fetched.has('rustc.wasm.gz'));
  assert.ok(!tree.fetched.has('rust-sysroot.tar.gz'));
  const custom = await run({ ...job, programArgs: ['--target', 'x86_64-pc-windows-gnu'] });
  assert.equal(custom.code, 0, custom.output);
  assert.match(custom.output, /native v0\.1\.0/);
  assert.ok(custom.fetched.has('rustc.wasm.gz'), 'Custom target probes must reach rustc');
  assert.equal(tree.lockfile.path, 'Cargo.lock');
  assert.ok(!tree.buildOutput && !tree.ranProgram);
  const locked = { ...job, files: { ...files, 'Cargo.lock': tree.lockfile.bytes } };
  const reverse = await run({ ...locked, programArgs: ['-e', 'features', '-i', 'widget', '--locked'] });
  assert.equal(reverse.code, 0, reverse.output);
  assert.match(reverse.output, /widget feature "extra"[\s\S]*app v0\.1\.0/);
  assert.equal(reverse.lockfile, undefined);
  const platforms = await run({ ...locked, programArgs: ['--target=all'] });
  assert.equal(platforms.code, 0, platforms.output);
  assert.match(platforms.output, /native v0\.1\.0/);
  const unknown = await run({ ...job, programArgs: ['-i', 'absent'] });
  assert.equal(unknown.code, 101, unknown.output);
  assert.match(unknown.output, /absent/);
  const help = await run({ ...job, programArgs: ['--help'] });
  assert.equal(help.code, 0, help.output);
  assert.match(help.output, /cargo tree/i);
  assert.ok(!help.fetched.has('rustc.wasm.gz'));
});

test('Cargo check selects workspace packages and features and reports type errors without running', async () => {
  const job = { command: 'browser-rust', target: 'cargo-check', script: 'Cargo.toml', files: {
    'Cargo.toml': '[workspace]\nmembers=["core", "broken"]\nresolver="2"\n',
    'core/Cargo.toml': '[package]\nname="core-demo"\nversion="0.1.0"\nedition="2021"\n[features]\nfast=[]',
    'core/src/lib.rs': '#[cfg(not(feature="fast"))] compile_error!("enable fast");',
    'broken/Cargo.toml': '[package]\nname="broken"\nversion="0.1.0"\nedition="2021"',
    'broken/src/lib.rs': 'pub fn value() -> u32 { "invalid" }',
  } };
  for (const [target, programArgs] of [
    ['cargo-check', ['-p', 'core-demo', '--features=fast']],
    ['cargo-build', ['-pcore-demo', '-Ffast']],
  ]) {
    const selected = await run({ ...job, target, programArgs });
    assert.equal(selected.code, 0, selected.output);
    assert.ok(!selected.ranProgram);
  }
  const broken = await run({ ...job, programArgs: ['--workspace', '--all-features'] });
  assert.equal(broken.code, 101, broken.output);
  assert.match(broken.output, /mismatched types/);
  assert.ok(broken.cargoDiagnostics.some(item => item.path.endsWith('/broken/src/lib.rs')));
  for (const target of ['cargo-check', 'cargo-build', 'clippy']) {
    const both = await run({ ...job, target, cargoDirectory: cwd, programArgs: ['--workspace', '--keep-going'] });
    assert.equal(both.code, 101, both.output);
    assert.match(both.output, /enable fast/);
    assert.match(both.output, /mismatched types/);
    assert.deepEqual(both.cargoDiagnostics.map(file => file.path).sort(), [
      cwd + '/broken/src/lib.rs', cwd + '/core/src/lib.rs',
    ]);
  }
  const help = await run({ ...job, programArgs: ['--help'] });
  assert.equal(help.code, 0, help.output);
  assert.match(help.output, /cargo check/i);
  assert.ok(!help.fetched.has('rustc.wasm.gz'));
  await assert.rejects(run({ ...job, programArgs: ['-p'] }), /requires a value/);
});

test('Cargo builds the selected Rust binary with a workspace path dependency', async () => {
  const files = {
    'Cargo.toml': '[workspace]\nmembers = ["app", "message"]\nresolver = "2"\n',
    'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n'
      + '[dependencies]\nmessage = { path = "../message" }\n',
    'app/src/main.rs': `fn main() {
        println!("{}: {}", message::hello(), std::env::args().nth(1).unwrap());
        std::process::exit(23);
    }`,
    'app/src/bin/other.rs': 'fn main() { panic!("Selected the wrong binary"); }',
    'message/Cargo.toml': '[package]\nname = "message"\nversion = "0.1.0"\nedition = "2021"\n',
    'message/src/lib.rs': 'pub fn hello() -> &\'static str { "local Rust crate" }',
  };
  const cargo = await run({
    command: 'browser-rust', script: 'app/src/main.rs', files, programArgs: ['two words'],
  });
  assert.equal(cargo.code, 23, cargo.output);
  assert.equal(cargo.ranProgram, true);
  assert.match(cargo.output, /local Rust crate: two words/);
  assert.equal(cargo.fetched.has('rust-host-sysroot.tar.gz'), false);

  const broken = await run({
    command: 'browser-rust', script: 'app/src/bin/other.rs',
    files: { ...files, 'app/src/bin/other.rs': 'fn main() { message::missing(); }' },
  });
  assert.notEqual(broken.code, 0);
  assert.equal(broken.ranProgram, undefined);
  assert.match(broken.output, /cannot find function `missing`/);
  assert.doesNotMatch(broken.output, /"\$message_type"/);
  const [file] = broken.cargoDiagnostics;
  assert.equal(file.path, `${cwd}/app/src/bin/other.rs`);
  assert.equal(file.items[0].code, 'E0425');
  assert.equal(file.items[0].severity, 1);

  const mismatch = await run({
    command: 'browser-rust', script: 'app/src/main.rs',
    files: { ...files, 'app/src/main.rs': 'fn main() { message::hello("text"); }',
      'message/src/lib.rs': 'pub fn hello(_: usize) {}' },
  });
  assert.notEqual(mismatch.code, 0);
  const [caller, declaration] = mismatch.cargoDiagnostics;
  assert.equal(caller.items[0].code, 'E0308');
  assert.equal(declaration.path, cwd + '/message/src/lib.rs');
  assert.equal(declaration.items[0].message, 'function defined here');
  assert.ok(caller.items[0].links.some(link => link.uri === 'file://' + declaration.path));
});

test('Cargo runs the selected integration test harness and forwards its filter', async () => {
  const files = {
    'Cargo.toml': '[workspace]\nmembers=["member"]\nresolver="2"',
    'member/data.txt': '42',
    'member/Cargo.toml': '[package]\nname="widget"\nversion="0.1.0"\nedition="2021"\n'
      + '[[test]]\nname="api"\npath="checks/api.rs"',
    'member/src/lib.rs': 'pub fn answer() -> u8 { 42 }',
    'member/src/main.rs': 'fn main() { println!("wrong binary"); }',
    'member/checks/api.rs': `#[test]
fn passes() {
    assert_eq!(widget::answer().to_string(), std::fs::read_to_string("data.txt").unwrap());
    assert!(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("data.txt").exists());
}
#[test]
fn fails() { assert_eq!(widget::answer(), 0); }
#[test]
#[should_panic(expected = "expected message")]
fn expected_panic() { panic!("expected message"); }
#[test]
#[should_panic(expected = "other message")]
fn wrong_panic() { panic!("wrong message"); }
#[test]
#[ignore]
fn skipped() { panic!("ignored"); }`,
  };
  const options = { command: 'browser-rust', script: 'member/checks/api.rs', files };
  const passing = await run({ ...options, programArgs: ['passes', '--exact'] });
  assert.equal(passing.code, 0, passing.output);
  assert.match(passing.output, /1 passed; 0 failed;.*4 filtered out/);
  const suite = await run(options);
  assert.equal(suite.code, 101, suite.output);
  assert.match(suite.output, /assertion.*failed/);
  assert.match(suite.output, /panic did not contain expected string/);
  assert.match(suite.output, /2 passed; 2 failed; 1 ignored/);
  assert.ok(suite.output.indexOf('test fails ... FAILED') < suite.output.indexOf('test passes ... ok'));
  const listed = await run({ ...options, programArgs: ['--list'] });
  assert.equal(listed.code, 0, listed.output);
  assert.match(listed.output, /5 tests, 0 benchmarks/);
  const custom = await run({ ...options, programArgs: ['my-flag'], files: {
    ...files,
    'member/Cargo.toml': files['member/Cargo.toml'] + '\nharness=false',
    'member/checks/api.rs': 'fn main() { println!("custom {}", std::env::args().nth(1).unwrap()); }',
  } });
  assert.equal(custom.code, 0, custom.output);
  assert.match(custom.output, /custom my-flag/);
  assert.equal(custom.fetched.has('libtest.rlib.gz'), false);
  const checked = await run({ ...options, target: 'clippy', files: {
    ...files,
    'member/checks/api.rs': '#![deny(clippy::bool_comparison)]\n#[test] fn compare() { let value = widget::answer() == 42; assert!(value == true); }',
  } });
  assert.equal(checked.code, 101, checked.output);
  assert.ok(checked.cargoDiagnostics.some(file => file.items.some(item => item.code === 'clippy::bool_comparison')));
});

test('Cargo runs example targets and respects virtual workspace defaults', async () => {
  const files = {
    'Cargo.toml': '[workspace]\nmembers=["app","other"]\ndefault-members=["app"]\nresolver="2"',
    'app/Cargo.toml': '[package]\nname="app"\nversion="0.1.0"\nedition="2021"\ndefault-run="demo"\n'
      + '[[example]]\nname="demo"\npath="samples/demo.rs"\n'
      + '[[example]]\nname="library"\npath="samples/library.rs"\ncrate-type=["rlib"]',
    'app/src/bin/demo.rs': 'fn main() { println!("default binary"); }',
    'app/src/main.rs': 'fn main() { panic!("wrong target"); }',
    'app/src/lib.rs': 'pub fn answer() -> i32 { 42 }',
    'app/samples/demo.rs': 'fn main() { println!("example {} {}", app::answer(), std::env::args().nth(1).unwrap()); std::process::exit(7); }',
    'app/samples/library.rs': 'pub fn helper() {}',
    'other/Cargo.toml': '[package]\nname="other"\nversion="0.1.0"\nedition="2021"',
    'other/src/main.rs': 'fn main() { println!("explicit member"); }',
  };
  const example = await run({ command: 'browser-rust', script: 'app/samples/demo.rs', files, programArgs: ['two words'] });
  assert.equal(example.code, 7, example.output);
  assert.match(example.output, /example 42 two words/);
  const terminal = { command: 'browser-rust', target: 'cargo-run', script: 'Cargo.toml', files };
  const help = await run({ ...terminal, programArgs: ['-h'] });
  assert.equal(help.code, 0, help.output);
  assert.match(help.output, /cargo run/);
  assert.equal(help.fetched.has('rustc.wasm.gz'), false);
  const missingLock = await run({ ...terminal, programArgs: ['--locked'] });
  assert.equal(missingLock.code, 101, missingLock.output);
  assert.equal(missingLock.ranProgram, undefined);
  assert.equal(missingLock.lockfile, undefined);
  assert.equal(missingLock.fetched.has('rustc.wasm.gz'), false);
  const selected = await run({ ...terminal, environment: { BUILD_LABEL: 'sample task' }, files: { ...files,
    'app/samples/demo.rs': 'fn main() { println!("example 42 {} {} {}", std::env::args().nth(1).unwrap(), env!("BUILD_LABEL"), std::env::var("BUILD_LABEL").unwrap()); std::process::exit(7); }',
    'Cargo.lock': example.lockfile.bytes },
    programArgs: ['--locked', '-p', 'app', '--example', 'demo', '--', 'two words'] });
  assert.equal(selected.code, 7, selected.output);
  assert.equal(selected.ranProgram, true);
  assert.match(selected.output, /example 42 two words sample task sample task/);
  assert.doesNotMatch(selected.output, /never executed/);
  assert.ok(selected.buildOutput);
  const workspace = await run({ command: 'browser-rust', script: 'Cargo.toml', files });
  assert.equal(workspace.code, 0, workspace.output);
  assert.match(workspace.output, /default binary/);
  const other = await run({ command: 'browser-rust', script: 'other/src/main.rs', files });
  assert.equal(other.code, 0, other.output);
  assert.match(other.output, /explicit member/);
  await assert.rejects(run({ command: 'browser-rust', script: 'app/samples/library.rs', files }), /example builds a library/);
});

test('Cargo runs build.rs with a writable OUT_DIR and applies its directives', async () => {
  const cargo = await run({ command: 'browser-rust', script: 'src/main.rs', files: {
    'Cargo.toml': '[package]\nname = "generated"\nversion = "0.1.0"\nedition = "2021"\n'
      + '[build-dependencies]\ngenerator = { path = "generator" }\n',
    'generator/Cargo.toml': '[package]\nname = "generator"\nversion = "0.1.0"\nedition = "2021"\n',
    'generator/src/lib.rs': `pub fn rust_source(message: &str) -> String {
        format!("const MESSAGE: &str = {message:?};")
    }`,
    'message.txt': 'built in the browser',
    'build.rs': `fn main() {
        assert_eq!(std::env::current_dir().unwrap(),
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")));
        let message = std::fs::read_to_string("message.txt").unwrap();
        let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
        std::fs::write(out.join("generated.rs"), generator::rust_source(&message)).unwrap();
        println!("cargo:rerun-if-changed=message.txt");
        println!("cargo:rustc-env=BUILD_CHANNEL=browser");
        println!("cargo:rustc-cfg=browser_generated");
    }`,
    'src/main.rs': `
        include!(concat!(env!("OUT_DIR"), "/generated.rs"));
        fn main() {
            println!("{MESSAGE} on {}", env!("BUILD_CHANNEL"));
        }`,
  } });
  assert.equal(cargo.code, 0, cargo.output);
  assert.equal(cargo.ranProgram, true);
  assert.match(cargo.output, /built in the browser on browser/);
  assert.equal(cargo.fetched.has('rust-host-sysroot.tar.gz'), true);
  const [generated] = cargo.buildOutput.packages;
  assert.equal(generated.manifest, 'Cargo.toml');
  assert.deepEqual(generated.cfg, ['browser_generated']);
  assert.deepEqual(generated.env, [['BUILD_CHANNEL', 'browser']]);
  assert.deepEqual(generated.files.map(([name, content]) => [name, new TextDecoder().decode(content)]),
    [['generated.rs', 'const MESSAGE: &str = "built in the browser";']]);
});

function crateTar(name, files, version) {
  const blocks = [];
  for (const [path, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(`${name}-${version}/${path}`, 0);
    header.write('0000644\0', 100);
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000001\0', 136);
    header.fill(32, 148, 156);
    header.write('0', 156);
    header.write('ustar\0' + '00', 257);
    const sum = header.reduce((previous, byte) => previous + byte, 0);
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

test('Cargo checks, unpacks, and compiles direct and transitive sparse registry packages', { timeout: 20000 }, async () => {
  const registry = new Map([['https://index.crates.io/config.json', '{"dl":"https://static.crates.io/crates"}']]);
  const manifest = (name, version = '0.1.0') => `[package]\nname = "${name}"\nversion = "${version}"\nedition = "2021"\n`;
  function publish(name, source, dependency, version = '0.1.0') {
    const archive = crateTar(name, {
      'Cargo.toml': manifest(name, version) + (dependency ? `[dependencies]\n${dependency} = "0.1"\n` : ''),
      'src/lib.rs': source,
    }, version);
    const deps = dependency ? [{ name: dependency, req: '^0.1', features: [], optional: false,
      default_features: true, target: null, kind: 'normal', registry: null }] : [];
    const index = JSON.stringify({ name, vers: version, deps, features: {}, yanked: false,
      cksum: createHash('sha256').update(archive).digest('hex') });
    const url = `https://index.crates.io/qa/te/${name}`;
    registry.set(url, (registry.get(url) ?? '') + index + '\n');
    registry.set(`https://static.crates.io/crates/${name}/${name}-${version}.crate`, archive);
  }
  publish('qatesource', 'pub fn answer() -> u32 { 40 }');
  publish('qateshared', 'pub fn answer() -> u32 { qatesource::answer() + 2 }', 'qatesource');
  const files = {
    'Cargo.toml': manifest('cargo-browser-test') + '[dependencies]\nshared = { package = "qateshared", version = "0.1" }\n',
    'src/main.rs': 'fn main() { println!("crate answer: {}", shared::answer()); }',
  };
  const options = { command: 'browser-rust', script: 'src/main.rs', registry, files };
  const generate = { ...options, target: 'cargo-generate-lockfile' };
  const locked = await run({ ...generate, programArgs: ['--locked'] });
  assert.equal(locked.code, 101, locked.output);
  assert.equal(locked.lockfile, undefined);
  const generated = await run(generate);
  assert.equal(generated.code, 0, generated.output);
  assert.equal(generated.lockfile.path, 'Cargo.lock');
  const lock = new TextDecoder().decode(generated.lockfile.bytes);
  assert.match(lock, /name = "qateshared"/);
  assert.match(lock, /name = "qatesource"/);
  assert.ok(![...generated.fetched.keys()].some(name => name.endsWith('.crate') || name === 'rustc.wasm.gz'));
  const metadata = await run({ ...options, target: 'cargo-metadata', programArgs: ['--format-version', '1'] });
  assert.equal(metadata.code, 0, metadata.output);
  const graph = JSON.parse(metadata.output.split(/\r?\n/).find(line => line.startsWith('{')));
  const sharedPackage = graph.packages.find(pkg => pkg.name === 'qateshared');
  const sourcePackage = graph.packages.find(pkg => pkg.name === 'qatesource');
  const sharedNode = graph.resolve.nodes.find(node => node.id === sharedPackage.id);
  assert.ok(sharedNode.dependencies.includes(sourcePackage.id));
  assert.equal(metadata.lockfile.path, 'Cargo.lock');
  const fetchJob = { ...options, target: 'cargo-fetch' };
  const stale = await run({ ...fetchJob, programArgs: ['--locked'] });
  assert.equal(stale.code, 101, stale.output);
  assert.equal(stale.lockfile, undefined);
  const fetched = await run(fetchJob);
  assert.equal(fetched.code, 0, fetched.output);
  assert.ok(fetched.fetched.has('qatesource-0.1.0.crate'));
  assert.ok(fetched.fetched.has('qateshared-0.1.0.crate'));
  assert.ok(!fetched.fetched.has('rustc.wasm.gz'));
  assert.ok(!fetched.ranProgram);
  assert.equal(fetched.lockfile.path, 'Cargo.lock');
  const cargo = await run(options);
  assert.equal(cargo.code, 0, cargo.output);
  assert.match(cargo.output, /crate answer: 42/);
  assert.equal(cargo.fetched.has('qatesource-0.1.0.crate'), true);
  const { libraries, links } = cargo.buildOutput.registry;
  const shared = libraries.find(lib => lib.name === 'qateshared');
  const source = libraries.find(lib => lib.name === 'qatesource');
  assert.ok(source.files.some(([path]) => path === source.source));
  assert.deepEqual(links.find(link => link.source === shared.source).deps, [['qatesource', source.source]]);
  assert.deepEqual(links.find(link => link.source === '/workspace/src/main.rs').deps, [['shared', shared.source]]);
  publish('qatesource', 'pub fn answer() -> u32 { 100 }', undefined, '0.1.1');
  const pinned = await run({ ...options, files: { ...files, 'Cargo.lock': cargo.lockfile.bytes } });
  assert.equal(pinned.code, 0, pinned.output);
  assert.match(pinned.output, /crate answer: 42/);
  assert.equal(pinned.fetched.has('qatesource-0.1.1.crate'), false);
  assert.equal(pinned.lockfile, undefined);
  const update = {
    ...options, target: 'cargo-update', files: { ...files, 'Cargo.lock': cargo.lockfile.bytes },
  };
  const args = ['-p', 'qatesource', '--precise', '0.1.1'];
  const preview = await run({ ...update, programArgs: [...args, '--dry-run'] });
  assert.equal(preview.code, 0, preview.output);
  assert.equal(preview.lockfile, undefined);
  const missing = await run({ ...update, programArgs: ['-p', 'qatesource', '--precise', '9.9.9'] });
  assert.notEqual(missing.code, 0);
  assert.equal(missing.lockfile, undefined);
  const updated = await run({ ...update, programArgs: args });
  assert.equal(updated.code, 0, updated.output);
  assert.match(new TextDecoder().decode(updated.lockfile.bytes), /name = "qatesource"\nversion = "0.1.1"/);
  assert.equal(updated.fetched.has('rustc.wasm.gz'), false);
  const fresh = await run({ ...options, files: { ...files, 'Cargo.lock': updated.lockfile.bytes } });
  assert.equal(fresh.code, 0, fresh.output);
  assert.match(fresh.output, /crate answer: 102/);
});

test('Cargo gives rust-analyzer the generated sources and environment of a registry dependency', async () => {
  const manifest = name => `[package]\nname="${name}"\nversion="0.1.0"\nedition="2021"\n`;
  const name = 'buildfixture';
  const archive = crateTar(name, {
    'Cargo.toml': manifest(name),
    'src/lib.rs': 'include!(env!("API_PATH"));',
    'build.rs': `fn main() {
      let dir = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
      std::fs::write(dir.join("api.rs"), "pub fn answer() -> &'static str { include_str!(\\"message.txt\\") }").unwrap();
      std::fs::write(dir.join("message.txt"), "generated answer").unwrap();
      println!("cargo:rustc-env=API_PATH={}", dir.join("api.rs").display());
      println!("cargo:rustc-cfg=uses_generated_api");
    }`,
  }, '0.1.0');
  const index = { name, vers: '0.1.0', deps: [], features: {}, yanked: false,
    cksum: createHash('sha256').update(archive).digest('hex') };
  const registry = new Map([
    ['https://index.crates.io/config.json', '{"dl":"https://static.crates.io/crates"}'],
    ['https://index.crates.io/bu/il/buildfixture', JSON.stringify(index) + '\n'],
    ['https://static.crates.io/crates/buildfixture/buildfixture-0.1.0.crate', archive],
  ]);
  const files = {
    'Cargo.toml': manifest('uses-library') + '[dependencies]\nbuildfixture="=0.1.0"\n',
    'src/main.rs': 'fn main() { println!("{}", buildfixture::answer()); }',
  };
  const job = { command: 'browser-rust', script: 'src/main.rs', files, registry };
  const cargo = await run(job);
  assert.equal(cargo.code, 0, cargo.output);
  assert.match(cargo.output, /generated answer/);
  const snapshot = cargo.buildOutput.registry;
  const lib = snapshot.libraries.find(lib => lib.name === name);
  const sources = new Map(lib.files);
  assert.match(new TextDecoder().decode(sources.get(lib.env.API_PATH)), /pub fn answer/);
  assert.equal(new TextDecoder().decode(sources.get(lib.outDir + '/message.txt')), 'generated answer');
  const inputs = new Map(Object.entries(files).map(([path, text]) => [cwd + '/' + path, encoder.encode(text)]));
  const project = browserRustProject(inputs, cwd, new Map(), [{ root: cwd, ...snapshot }]);
  const dependency = project.crates.find(crate => crate.display_name === name);
  assert.equal(dependency.env.API_PATH, dependency.env.OUT_DIR + '/api.rs');
  assert.ok(dependency.source.include_dirs.includes(lib.outDir));
  assert.ok(dependency.cfg.includes('uses_generated_api'));
  const rebuilt = await run(job);
  assert.equal(rebuilt.code, 0, rebuilt.output);
  assert.equal(rebuilt.buildOutput.registry.libraries[0].outDir, lib.outDir);
});

test('Cargo discovers nested config from the terminal and builds with a relative vendor directory', async () => {
  const pkg = (name, rest = '') => `[package]\nname="${name}"\nversion="0.1.0"\nedition="2021"\n${rest}`;
  const files = {
    'repo/.cargo/config.toml': '[source.crates-io]\nreplace-with="vendored"\n[source.vendored]\ndirectory="vendor"\n[env]\nPARENT="base"\nLAYER="root"',
    'repo/tools/.cargo/config.toml': '[env]\nLAYER="tools"',
    'repo/client/.cargo/config.toml': '[env]\nLAYER="client"',
    'repo/client/Cargo.toml': pkg('client', '[dependencies]\nfixture={package="savedlib",version="=0.1.0"}\n[dependencies.older]\npackage="savedlib"\nversion="=0.0.1"'),
    'repo/client/src/main.rs': 'fn main(){println!("{} {} {}",env!("PARENT"),env!("LAYER"),fixture::value() + older::value())}',
    'repo/vendor/savedlib/Cargo.toml': pkg('savedlib'),
    'repo/vendor/savedlib/.cargo-checksum.json': '{"files":{},"package":null}',
    'repo/vendor/savedlib/src/lib.rs': 'pub fn value()->u8{40}',
    'repo/vendor/older/Cargo.toml': pkg('savedlib').replace('0.1.0', '0.0.1'),
    'repo/vendor/older/.cargo-checksum.json': '{"files":{},"package":null}',
    'repo/vendor/older/src/lib.rs': 'pub fn value()->u8{2}',
  };
  const job = { command: 'browser-rust', target: 'cargo-run', script: 'repo/client/Cargo.toml', files };
  async function runCargo(subdir) {
    return run({ ...job, cargoDirectory: cwd + '/repo/' + subdir, programArgs: ['--offline'] });
  }
  const tools = await runCargo('tools/empty');
  assert.equal(tools.code, 0, tools.output);
  assert.match(tools.output, /base tools 42/);
  const client = await runCargo('client');
  assert.equal(client.code, 0, client.output);
  assert.match(client.output, /base client 42/);
  const entries = new Map(Object.entries(files).map(([path, text]) => [cwd + '/' + path, encoder.encode(text)]));
  const snapshot = client.buildOutput.registry;
  const { crates } = browserRustProject(entries, cwd, new Map(), [{ ...snapshot, root: cwd }]);
  const app = crates.find(crate => crate.display_name === 'client');
  const dependency = app.deps.find(dep => dep.name === 'fixture');
  assert.equal(crates[dependency?.crate]?.root_module, cwd + '/repo/vendor/savedlib/src/lib.rs');
  const older = app.deps.find(dep => dep.name === 'older');
  assert.equal(crates[older?.crate]?.root_module, cwd + '/repo/vendor/older/src/lib.rs');
  assert.equal(snapshot.libraries.length, 0, 'vendored source already lives in the project');
  files['repo/tools/.cargo/config.toml'] = '[env';
  const invalid = await runCargo('tools');
  assert.equal(invalid.code, 101, invalid.output);
  assert.match(invalid.output, /config.toml/);
});

test('Cargo resolves offline from downloaded crates, checks archives and enforces frozen lockfiles', async t => {
  const packages = new Map();
  const cache = {
    async put(key, response) { packages.set(key, response); },
    async keys() { return [...packages.keys()].map(url => new Request(url)); },
    async match(key) { return packages.get(key.url ?? key)?.clone(); },
  };
  const previous = globalThis.caches;
  globalThis.caches = { async open(name) { return name === 'zed-crates-io-v1' ? cache : undefined; } };
  t.after(() => { if (previous) globalThis.caches = previous; else delete globalThis.caches; });
  const name = 'savedcrate';
  const registry = new Map([['https://index.crates.io/config.json', '{"dl":"https://static.crates.io/crates"}']]);
  const index = 'https://index.crates.io/sa/ve/savedcrate';
  const archiveUrl = 'https://static.crates.io/crates/savedcrate/savedcrate-0.1.0.crate';
  const manifest = (name, version) => `[package]\nname="${name}"\nversion="${version}"\nedition="2021"\n`;
  const archive = crateTar(name, { 'Cargo.toml': manifest(name, '0.1.0'), 'src/lib.rs': 'pub fn answer() -> u8 { 42 }' }, '0.1.0');
  const record = { name, vers: '0.1.0', deps: [], features: {}, yanked: false, cksum: createHash('sha256').update(archive).digest('hex') };
  registry.set(index, [record, { ...record, vers: '0.1.1' }].map(r => JSON.stringify(r)).join('\n') + '\n');
  registry.set(archiveUrl, archive);
  const files = {
    'Cargo.toml': manifest('offline-demo', '0.1.0') + '[dependencies]\nsavedcrate="=0.1.0"\n',
    'src/main.rs': 'fn main(){println!("offline {}",savedcrate::answer())}',
  };
  const job = { command: 'browser-rust', script: 'Cargo.toml', files };
  const fetchJob = { ...job, target: 'cargo-fetch' };
  const first = await run({ ...fetchJob, programArgs: ['--offline'] });
  assert.equal(first.code, 101, first.output);
  assert.equal(first.fetched.has('savedcrate'), false);
  const online = await run({ ...fetchJob, registry });
  assert.equal(online.code, 0, online.output);
  assert.ok(packages.has(archiveUrl));
  const info = { ...job, target: 'cargo-info', cargoDirectory: cwd };
  const local = await run({ ...info, programArgs: ['offline-demo'], registry });
  assert.equal(local.code, 0, local.output);
  assert.match(local.output, /offline-demo/);
  const selected = await run({ ...info, programArgs: ['savedcrate'], registry });
  assert.equal(selected.code, 0, selected.output);
  assert.match(selected.output, /version: 0\.1\.0/);
  assert.equal(selected.lockfile.path, 'Cargo.lock');
  assert.match(new TextDecoder().decode(selected.lockfile.bytes), /name = "savedcrate"/);
  const remote = await run({ ...info, script: undefined, files: {}, programArgs: ['savedcrate@0.1.0', '--verbose'], registry });
  assert.equal(remote.code, 0, remote.output);
  assert.match(remote.output, /version: 0\.1\.0/);
  assert.equal(remote.fetched.has('rustc.wasm.gz'), false, 'package inspection only needs Cargo');
  const cached = await run({ ...info, script: undefined, files: {}, programArgs: ['--offline', 'savedcrate@0.1.0'] });
  assert.equal(cached.code, 0, cached.output);
  assert.match(cached.output, /version: 0\.1\.0/);
  assert.equal(cached.fetched.has('savedcrate'), false);
  const missing = await run({ ...info, script: undefined, files: {}, programArgs: ['--offline', 'missing-info-fixture'] });
  assert.equal(missing.code, 101, missing.output);
  assert.match(missing.output, /missing-info-fixture/);

  const vendorInfo = await run({ ...info, script: undefined, files: {
    '.cargo/config.toml': '[source.crates-io]\nreplace-with="local"\n[source.local]\ndirectory="vendor"',
    'vendor/.keep': '',
  }, programArgs: ['--offline', 'savedcrate'] });
  assert.equal(vendorInfo.code, 101, vendorInfo.output);
  assert.match(vendorInfo.output, /replaced with non-remote-registry source/);
  const missingLock = await run({ ...fetchJob, programArgs: ['--frozen'] });
  assert.equal(missingLock.code, 101, missingLock.output);
  assert.equal(missingLock.lockfile, undefined);
  // A similarly named program argument must still allow an online dependency fetch.
  packages.clear();
  const forwarded = await run({ ...job, registry, target: 'cargo-run', programArgs: ['argument', '--offline'] });
  assert.equal(forwarded.code, 0, forwarded.output);
  assert.ok(forwarded.fetched.has('savedcrate-0.1.0.crate'));
  let unrelatedReads = 0;
  packages.set('https://static.crates.io/crates/unrelated/unrelated-1.0.0.crate', {
    clone() { unrelatedReads++; return new Response('unrelated archive'); },
  });
  files['Cargo.lock'] = online.lockfile.bytes;
  const frozen = await run({ ...job, target: 'cargo-run', programArgs: ['--frozen'] });
  assert.equal(frozen.code, 0, frozen.output);
  assert.match(frozen.output, /offline 42/);
  assert.equal(frozen.lockfile, undefined);
  for (const resource of ['config.json', 'savedcrate', 'savedcrate-0.1.0.crate']) assert.equal(frozen.fetched.has(resource), false);
  const configuredOffline = await run({ ...job, target: 'cargo-run', files: {
    ...files, '.cargo/config.toml': '[net]\noffline=true',
  } });
  assert.equal(configuredOffline.code, 0, configuredOffline.output);
  assert.match(configuredOffline.output, /offline 42/);
  assert.equal(configuredOffline.fetched.has('savedcrate'), false);
  delete files['Cargo.lock'];
  files['Cargo.toml'] = files['Cargo.toml'].replace('=0.1.0', '0.1');
  const offline = await run({ ...job, target: 'cargo-build', programArgs: ['--offline'] });
  assert.equal(offline.code, 0, offline.output);
  const lib = offline.buildOutput.registry.libraries.find(lib => lib.name === name);
  assert.ok(lib?.files.some(([path]) => path === lib.source));
  assert.ok(offline.buildOutput.registry.links.some(link => link.deps.some(([dep, path]) => dep === name && path === lib.source)));
  assert.match(new TextDecoder().decode(offline.lockfile.bytes), /name = "savedcrate"\nversion = "0.1.0"/);
  const staleFiles = { ...files, 'Cargo.lock': online.lockfile.bytes,
    'Cargo.toml': files['Cargo.toml'].replace('savedcrate="0.1"', 'savedcrate="=0.1.1"') };
  const stale = await run({ ...fetchJob, files: staleFiles, programArgs: ['--frozen'] });
  assert.equal(stale.code, 101, stale.output);
  assert.equal(stale.lockfile, undefined);
  const editFiles = { ...files, 'Cargo.toml': manifest('offline-demo', '0.1.0') };
  const edit = await run({ ...job, files: editFiles, target: 'cargo-add', programArgs: ['--offline', name] });
  assert.equal(edit.code, 0, edit.output);
  assert.match(new TextDecoder().decode(edit.manifestEdit.cargoManifests[0].bytes), /savedcrate = "0.1.0"/);
  const configured = await run({ ...fetchJob, files: { ...files,
    '.cargo/config.toml': '[source.crates-io]\nreplace-with="vendor"\n[source.vendor]\ndirectory="/workspace/vendor"',
    'vendor/marker': '',
  }, programArgs: ['--offline', '--config', '/workspace/.cargo/config.toml'] });
  assert.equal(configured.code, 101, configured.output);
  assert.match(configured.output, /vendor/);
  packages.set(archiveUrl, new Response('damaged archive'));
  const damaged = await run({ ...fetchJob, programArgs: ['--offline'] });
  assert.equal(damaged.code, 101, damaged.output);
  assert.match(damaged.output, /checksum/);
  packages.delete(index + '?zed-cargo=1');
  const evicted = await run({ ...fetchJob, programArgs: ['--offline'] });
  assert.equal(evicted.code, 101, evicted.output);
  assert.equal(unrelatedReads, 0);
});

test('cargo test selects workspace members and runs their unit and integration suites', async () => {
  const files = {
    'Cargo.toml': '[workspace]\nmembers=["core", "other"]\ndefault-members=["core"]\nresolver="2"',
    'core/Cargo.toml': '[package]\nname="core-demo"\nversion="0.1.0"\nedition="2021"',
    'core/src/lib.rs': '#[test] fn unit_ok() { assert!(std::path::Path::new("Cargo.toml").is_file()); }',
    'core/src/main.rs': 'fn main() {} #[test] fn binary_ok() {}',
    'core/tests/api.rs': '#[test] fn api_ok() {}',
    'other/Cargo.toml': '[package]\nname="other"\nversion="0.1.0"\nedition="2021"',
    'other/src/lib.rs': '#[test] fn deliberate_failure() { assert_eq!(1, 2); }',
  };
  const options = { command: 'browser-rust', target: 'cargo-test', script: 'Cargo.toml', files };
  const help = await run({ ...options, programArgs: ['--help'] });
  assert.equal(help.code, 0);
  assert.match(help.output, /cargo test/);
  const defaults = await run(options);
  assert.equal(defaults.code, 0, defaults.output);
  for (const name of ['unit_ok', 'binary_ok', 'api_ok']) assert.match(defaults.output, new RegExp('test ' + name + ' ... ok'));
  assert.doesNotMatch(defaults.output, /deliberate_failure/);
  const failed = await run({ ...options, programArgs: ['-p', 'other', '--', '--exact', 'deliberate_failure'] });
  assert.equal(failed.code, 101, failed.output);
  assert.match(failed.output, /test deliberate_failure ... FAILED/);
  const custom = await run({ ...options, programArgs: ['--test', 'custom', '--', 'two words'], files: {
    ...files,
    'core/Cargo.toml': files['core/Cargo.toml'] + '\n[[test]]\nname="custom"\nharness=false',
    'core/tests/custom.rs': 'fn main() { assert_eq!(std::env::args().nth(1).as_deref(), Some("two words")); '
      + 'assert!(std::path::Path::new("Cargo.toml").is_file()); println!("custom harness passed"); }',
  } });
  assert.equal(custom.code, 0, custom.output);
  assert.match(custom.output, /custom harness passed/);
  assert.doesNotMatch(custom.output, /test unit_ok/);
});

test('Cargo runs benchmark harnesses and forwards arguments to a selected custom bench', async () => {
  const files = {
    'Cargo.toml': '[workspace]\nmembers=["core"]\nresolver="2"\n',
    'core/Cargo.toml': '[package]\nname="core-demo"\nversion="0.1.0"\nedition="2021"\n'
      + '[[bench]]\nname="custom"\npath="checks/custom.rs"\nharness=false\n',
    'core/src/lib.rs': 'pub fn value() -> u32 { 42 }',
    'core/checks/custom.rs': `fn main() {
      assert!(cfg!(test));
      assert!(std::path::Path::new("Cargo.toml").is_file());
      println!("custom {} {:?}", core_demo::value(), std::env::args().skip(1).collect::<Vec<_>>());
    }`,
    'core/benches/timing.rs': `#![feature(test)]
      extern crate test;
      #[bench] fn sum(b: &mut test::Bencher) { b.iter(|| test::black_box(core_demo::value())); }`,
  };
  const job = { command: 'browser-rust', target: 'cargo-bench', script: 'Cargo.toml', files };
  const custom = await run({ ...job, programArgs: ['-p', 'core-demo', '--bench', 'custom', '--', 'two words'] });
  assert.equal(custom.code, 0, custom.output);
  assert.match(custom.output, /custom 42 \["two words", "--bench"\]/);
  const compiled = await run({ ...job, programArgs: ['--bench', 'custom', '--no-run'] });
  assert.equal(compiled.code, 0, compiled.output);
  assert.doesNotMatch(compiled.output, /custom 42/);
  const active = await run({ ...job, target: 'wasi', script: 'core/checks/custom.rs', programArgs: ['active'] });
  assert.equal(active.code, 0, active.output);
  assert.match(active.output, /custom 42 \["active", "--bench"\]/);
  const timed = await run({ ...job, programArgs: ['--bench', 'timing', 'sum'] });
  assert.equal(timed.code, 0, timed.output);
  assert.match(timed.output, /sum[^\n]+bench:[^\n]+ns\/iter/);
});

test('cargo metadata resolves workspace targets and dependency IDs with editor paths', async () => {
  const pkg = name => `[package]\nname="${name}"\nversion="0.1.0"\nedition="2021"\n`;
  const files = {
    'demo/Cargo.toml': '[workspace]\nmembers=["app","widget"]\nresolver="2"',
    'demo/app/Cargo.toml': pkg('app') + '[dependencies]\nwidget={path="../widget",features=["fast"]}',
    'demo/app/src/main.rs': 'fn main() {}',
    'demo/widget/Cargo.toml': pkg('widget') + '[lib]\npath="entry.rs"\n[features]\nfast=[]\n[package.metadata]\nsample="/workspace"',
    'demo/widget/entry.rs': '',
  };
  const job = { command: 'browser-rust', target: 'cargo-metadata', script: 'demo/app/Cargo.toml', files };
  const query = (...args) => run({ ...job, programArgs: ['--format-version=1', ...args] });
  const unpack = result => {
    assert.equal(result.code, 0, result.output);
    return JSON.parse(result.output.split(/\r?\n/).find(line => line.startsWith('{')));
  };
  const workspaceQuery = (name, ...args) => run({
    ...job, target: 'cargo-' + name, cargoDirectory: cwd + '/demo/app/src', programArgs: args,
  });
  const located = await workspaceQuery('locate-project');
  assert.equal(unpack(located).root, cwd + '/demo/app/Cargo.toml');
  assert.equal(located.fetched.has('rustc.wasm.gz'), false);
  const root = await workspaceQuery('locate-project', '--workspace', '--message-format=plain');
  assert.equal(root.code, 0, root.output);
  assert.equal(root.output.trim(), cwd + '/demo/Cargo.toml');
  assert.equal((await workspaceQuery('pkgid', 'widget')).code, 101);
  const shallow = await query('--no-deps');
  assert.equal(unpack(shallow).resolve, null);
  assert.equal(shallow.lockfile, undefined);
  assert.equal((await query('--locked')).code, 101);
  const full = await query();
  const graph = unpack(full);
  assert.equal(graph.workspace_root, cwd + '/demo');
  const widget = graph.packages.find(pkg => pkg.name === 'widget');
  assert.equal(widget.targets[0].src_path, cwd + '/demo/widget/entry.rs');
  assert.equal(widget.metadata.sample, '/workspace');
  assert.ok(graph.workspace_members.includes(widget.id));
  assert.ok(graph.resolve.nodes.find(node => node.id === widget.id).features.includes('fast'));
  assert.ok(graph.resolve.nodes.some(node => node.deps.some(dep => dep.pkg === widget.id)));
  assert.equal(full.lockfile.path, 'demo/Cargo.lock');
  files['demo/Cargo.lock'] = full.lockfile.bytes;
  const packageId = await workspaceQuery('pkgid', '-p', 'widget');
  assert.equal(packageId.code, 0, packageId.output);
  assert.equal(packageId.output.trim(), widget.id);
  assert.equal(packageId.lockfile, undefined);
  assert.equal((await workspaceQuery('pkgid', 'missing')).code, 101);
  unpack(await query('--locked'));
  assert.equal((await query('--unknown-option')).code, 1);
});

test('Cargo edits the selected workspace member from another package directory', async () => {
  const pkg = name => `[package]\nname="${name}"\nversion="0.1.0"\nedition="2021"\n`;
  const files = {
    'Cargo.toml': '[workspace]\nmembers=["client","widget","other"]\nresolver="2"\n',
    'client/Cargo.toml': pkg('client'), 'client/src/main.rs': 'fn main(){println!("{}", widget::answer())}',
    'widget/Cargo.toml': pkg('widget'), 'widget/src/lib.rs': 'pub fn answer() -> u8 { 42 }',
    'other/Cargo.toml': pkg('other'), 'other/src/lib.rs': '',
  };
  const job = { command: 'browser-rust', script: 'other/Cargo.toml', files, cargoDirectory: cwd + '/other' };
  const preview = await run({ ...job, target: 'cargo-add', programArgs: ['-n', '-pclient', '--path', '../widget'] });
  assert.equal(preview.code, 0, preview.output);
  assert.match(preview.output, /Adding widget/);
  assert.match(preview.output, /dry.run/i);
  assert.equal(preview.manifestEdit, undefined);
  assert.equal(preview.lockfile, undefined);
  assert.equal(preview.fetched.has('rustc.wasm.gz'), false);
  const add = await run({ ...job, target: 'cargo-add', programArgs: ['-pclient', '--path', '../widget'] });
  assert.equal(add.code, 0, add.output);
  const edits = add.manifestEdit.cargoManifests;
  assert.deepEqual(edits.map(edit => edit.path), ['client/Cargo.toml']);
  assert.deepEqual(edits[0].original, encoder.encode(files['client/Cargo.toml']));
  files[edits[0].path] = new TextDecoder().decode(edits[0].bytes);
  files['Cargo.lock'] = add.manifestEdit.lockfile.bytes;
  const result = await run({ ...job, target: 'cargo-run', programArgs: ['--locked', '-p', 'client'] });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /42/);
  const removalPreview = await run({ ...job, target: 'cargo-remove', programArgs: ['--dry-run', '--package=client', 'widget'] });
  assert.equal(removalPreview.code, 0, removalPreview.output);
  assert.match(removalPreview.output, /Removing widget/);
  assert.equal(removalPreview.manifestEdit, undefined);
  assert.equal(removalPreview.lockfile, undefined);
  const invalidPreview = await run({ ...job, target: 'cargo-remove', programArgs: ['-n', '-pclient', 'missing'] });
  assert.equal(invalidPreview.code, 101);
  assert.equal(invalidPreview.manifestEdit, undefined);
  const remove = await run({ ...job, target: 'cargo-remove', programArgs: ['--package=client', 'widget'] });
  assert.equal(remove.code, 0, remove.output);
  assert.deepEqual(remove.manifestEdit.cargoManifests.map(edit => edit.path), ['client/Cargo.toml']);
  assert.doesNotMatch(new TextDecoder().decode(remove.manifestEdit.cargoManifests[0].bytes), /widget/);
  const missing = await run({ ...job, target: 'cargo-remove', programArgs: ['-p', 'missing', 'widget'] });
  assert.notEqual(missing.code, 0);
  assert.equal(missing.manifestEdit, undefined);
});

test('Cargo removes the last inherited dependency from the member and workspace manifests', async () => {
  const root = '[workspace]\nmembers=["app", "widget"]\nresolver="2"\n';
  const app = '[package]\nname="app"\nversion="0.1.0"\nedition="2021"\n';
  const files = {
    'Cargo.toml': root + '[workspace.dependencies]\nwidget={path="widget"}\n',
    'app/Cargo.toml': app + '[dependencies]\nwidget.workspace=true\n',
    'app/src/lib.rs': '', 'widget/src/lib.rs': '',
    'widget/Cargo.toml': '[package]\nname="widget"\nversion="0.1.0"\nedition="2021"\n',
  };
  const result = await run({ command: 'browser-rust', script: 'Cargo.toml', cargoDirectory: cwd, files,
    target: 'cargo-remove', programArgs: ['--package', 'app', 'widget'] });
  assert.equal(result.code, 0, result.output);
  const manifests = result.manifestEdit.cargoManifests;
  assert.deepEqual(manifests.map(file => file.path).sort(), ['Cargo.toml', 'app/Cargo.toml']);
  for (const file of manifests) {
    assert.deepEqual(file.original, encoder.encode(files[file.path]));
    assert.doesNotMatch(new TextDecoder().decode(file.bytes), /\[.*dependencies\]/);
  }
});

test('Cargo adds and removes a renamed local dev dependency from a package subdirectory', async () => {
  const files = {
    'Cargo.toml': '[workspace]\nmembers=["app", "local crates/widget"]\nresolver="2"\n',
    'app/Cargo.toml': '[package]\nname="app"\nversion="0.1.0"\nedition="2021"\n',
    'app/src/lib.rs': '#[test]\nfn feature_enabled() { assert_eq!(tool::answer(), 42); }',
    'local crates/widget/Cargo.toml': '[package]\nname="widget"\nversion="0.1.0"\nedition="2021"\n[features]\ndefault=["legacy"]\nlegacy=[]\nanswer=["nested"]\nnested=[]\n',
    'local crates/widget/src/lib.rs': '#[cfg(feature="answer")] pub fn answer() -> usize { 42 }',
  };
  const job = { command: 'browser-rust', script: 'app/Cargo.toml', files, cargoDirectory: cwd + '/app/src' };
  const add = await run({ ...job, target: 'cargo-add', programArgs: [
    '--dev', '--path', '../../local crates/widget', '--rename', 'tool', '--no-default-features', '-Fanswer',
  ] });
  assert.equal(add.code, 0, add.output);
  assert.equal(add.fetched.has('rustc.wasm.gz'), false);
  assert.equal(add.fetched.has('rust-sysroot.tar.gz'), false);
  const manifest = new TextDecoder().decode(add.manifestEdit.cargoManifests[0].bytes);
  assert.match(manifest, /\[dev-dependencies\]/);
  assert.match(manifest, /tool = .*path = "\.\.\/local crates\/widget"/);
  assert.match(manifest, /features = \["answer"\]/);
  assert.match(manifest, /default-features = false/);
  files['app/Cargo.toml'] = manifest;
  const tests = await run({ ...job, target: 'cargo-test' });
  assert.equal(tests.code, 0, tests.output);
  assert.match(tests.output, /feature_enabled \.\.\. ok/);
  const entries = new Map(Object.entries(files).map(([path, text]) => [cwd + '/' + path, encoder.encode(text)]));
  const { crates } = browserRustProject(entries, cwd, new Map(), [{ ...tests.buildOutput.registry, root: cwd }]);
  const widget = crates.find(crate => crate.display_name === 'widget');
  assert.deepEqual(widget.cfg.toSorted(), ['feature="answer"', 'feature="nested"']);
  const remove = await run({ ...job, target: 'cargo-remove', programArgs: ['--dev', 'tool'] });
  assert.equal(remove.code, 0, remove.output);
  assert.equal(remove.fetched.has('rustc.wasm.gz'), false);
  assert.equal(remove.fetched.has('rust-sysroot.tar.gz'), false);
  assert.doesNotMatch(new TextDecoder().decode(remove.manifestEdit.cargoManifests[0].bytes), /tool =/);
  await assert.rejects(run({ ...job, target: 'cargo-add', programArgs: ['--path=../../../elsewhere'] }), /outside the open project/);
});
