// Build Rust's WASI test harness with the same compiler and libraries that consume it.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile as save } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WorkerHost } from '../../tests/fixtures/zed-worker-host.mjs';
import { PreopenDirectory } from '../../editor/runtime/rust/wasi/index.js';
import { writeFile } from '../../editor/runtime/terminal-wasi.js';
import { loadRustToolchain, RUST_ENV, runRustTool } from '../../editor/runtime/compiler/rustc.js';

const [source, output] = process.argv.slice(2);
if (!source || !output) throw new Error('Usage: node build-browser-libtest.mjs RUST_SOURCE COMPILER_OUTPUT');
const scratch = await mkdtemp(join(tmpdir(), 'browser-libtest-'));
try {
  const library = 'library/test/src';
  await mkdir(join(scratch, 'library/test'), { recursive: true });
  await cp(join(source, library), join(scratch, library), { recursive: true });
  const copied = join(scratch, library);
  const files = (await readdir(copied, { recursive: true })).filter(file => file.endsWith('.rs')).sort();
  const input = createHash('sha256');
  for (const file of files) {
    input.update(file + '\0').update(createHash('sha256').update(await readFile(join(copied, file))).digest());
  }
  if (input.digest('hex') !== '593323685587dee7cf3d2ff1d553506eea89faa31e54c1f8256a7889e70f1d21') {
    throw new Error('libtest sources differ from the pinned Rust revision.');
  }
  const patch = fileURLToPath(new URL('./libtest-browser.patch', import.meta.url));
  execFileSync('patch', ['-s', '-p1', '-i', patch], { cwd: scratch });

  const events = new EventTarget();
  globalThis.Worker = WorkerHost;
  globalThis.addEventListener = events.addEventListener.bind(events);
  globalThis.removeEventListener = events.removeEventListener.bind(events);
  globalThis.fetch = async url => new Response(await readFile(new URL(url)));

  const { wasmModule, sysroot } = await loadRustToolchain();
  const project = new PreopenDirectory('/rust', new Map());
  const build = new PreopenDirectory('/build', new Map());
  const root = new PreopenDirectory('/', new Map([['rust', project.dir], ['build', build.dir], ['sysroot', sysroot.dir]]));
  for (const file of files) writeFile(project.dir, '/' + file, await readFile(join(copied, file)), true);
  const target = 'wasm32-wasip1';
  const lib = 'lib/rustlib/' + target + '/lib';
  let libs = sysroot.dir;
  for (const component of lib.split('/')) libs = libs.contents.get(component);
  const args = ['rustc', '--edition=2021', '--crate-name=test', '--crate-type=rlib', '--target', target,
    '--sysroot', '/sysroot', '-Zthreads=1', '-Ccodegen-units=1', '-Copt-level=2', '-Cpanic=abort',
    '-Zcrate-attr=feature(rustc_private)', '-Cmetadata=browser-libtest', '/rust/lib.rs', '-o', '/build/libtest.rlib'];
  for (const name of ['getopts', 'libc']) {
    const path = [...libs.contents.keys()].find(file => file.startsWith('lib' + name + '-') && file.endsWith('.rlib'));
    if (!path) throw new Error('Missing sysroot crate ' + name);
    args.push('--extern', name + '=/sysroot/' + lib + '/' + path);
  }
  const code = await runRustTool({ wasmModule, args, env: [...RUST_ENV, 'TMPDIR=/build'], directories: [project, sysroot, build, root],
    stdout: bytes => process.stdout.write(bytes), stderr: bytes => process.stderr.write(bytes) });
  if (code) throw new Error('libtest compilation exited with ' + code);
  const filename = 'libtest.rlib.gz';
  const data = gzipSync(build.dir.contents.get('libtest.rlib').data, { level: 9 });
  const manifestPath = resolve(output, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest[filename] = createHash('sha256').update(data).digest('hex');
  await save(resolve(output, filename), data);
  await save(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
} finally {
  await rm(scratch, { recursive: true, force: true });
}
