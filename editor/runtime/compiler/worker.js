import { ConsoleStdout, Directory, File, OpenFile, PreopenDirectory, wasi as errno } from '../rust/wasi/index.js';
import WASI from '../rust/wasi/wasi.js?v=utf8-argv-1';
import { TerminalOutput, TerminalStdin, mountArchive, writeFile } from '../terminal-wasi.js?v=archive-mount-1';
import { clangTerminal } from './clang-terminal.js';
import { ClangObjectCache } from './clang-cache.js?v=linked-wasi-1';
import { compilerManifest } from './manifest.js';
import { ObjectOutput } from './object-output.js';
import { loadArchive, loadModule } from './assets.js';
import {
  BUILD_CONFIG, CLANG_TARGETS, parseBuildConfig, isProjectRelativePath, clangLibraryPaths, clangCompileOptions, isDefaultClangSource, isClangSource,
} from './build-settings.js?v=clang-build-inputs-1';

const CC_OUTPUT = '/.zed-compiler';
const clangAssets = new Map();
const CLANG_SYSROOTS = new Map([
  ['wasi', 'wasi-sdk.tar.gz'],
  ['linux-x86_64-static', 'linux-x86_64-sdk.tar.gz'],
]);

function loadClangAsset(name, load) {
  if (!clangAssets.has(name)) {
    clangAssets.set(name, load(name).catch(error => {
      clangAssets.delete(name);
      throw error;
    }));
  }
  return clangAssets.get(name);
}

function loadClangToolchain(target) {
  const sdk = CLANG_SYSROOTS.get(target);
  return Promise.all([
    loadClangAsset('clang.wasm.gz', loadModule),
    loadClangAsset('lld.wasm.gz', loadModule),
    sdk ? loadClangAsset(sdk, loadArchive) : null,
  ]);
}

const LINUX_HEADERS = [
  '/linux/include', '/linux/libc/include/x86_64-linux-musl', '/linux/libc/include/generic-musl',
  '/linux/libc/include/x86-linux-any', '/linux/libc/include/any-linux-any',
];
const LINUX_CXX_HEADERS = [
  '/linux/libcxx/include', '/linux/libcxxabi/include', ...LINUX_HEADERS, '/linux/libunwind/include',
];
const encoder = new TextEncoder();
const linuxStartup = encoder.encode(`
extern int main(void);
__attribute__((weak,noreturn)) void _start(void) {
    long code = main();
    __asm__ volatile ("syscall" : : "a"(60L), "D"(code) : "rcx", "r11", "memory");
    __builtin_unreachable();
}
`);

function print(output, message) {
  output.write(encoder.encode(message + '\n'));
}

async function runTool(module, args, mounts, output, stdin, stdout, env = [], objectCache) {
  const tty = new ConsoleStdout(bytes => output.write(bytes));
  tty.fd_pwrite = () => ({ ret: errno.ERRNO_SPIPE, nwritten: 0 });
  const input = stdin ? new TerminalStdin(stdin, output) : new OpenFile(new File([]));
  const wasi = new WASI(args, env, [input, stdout ?? tty, tty, ...mounts], { debug: false });
  objectCache?.observeSystemCalls(wasi.wasiImport);
  const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi.wasiImport });
  return wasi.start(instance);
}

async function runProgram(data, executable, args, project, output, stdin, testMounts, env = []) {
  print(output, 'Running WebAssembly');
  const module = await WebAssembly.compile(data);
  if (testMounts && WebAssembly.Module.imports(module).some(entry => entry.module === 'zed_libtest')) {
    const { runRustTests } = await import('./rust-test.js?v=cargo-test-1');
    return { code: runRustTests(module, [executable, ...args], testMounts, output, env), ranProgram: true };
  }
  if (!WebAssembly.Module.exports(module).some(entry => entry.kind === 'function' && entry.name === '_start')) {
    throw new Error('Expected a WASI command with a _start function.');
  }
  let code;
  try {
    code = await runTool(module, [executable, ...args], testMounts?.() ?? [project], output, stdin, undefined, env);
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw new Error(`WebAssembly trapped: ${error.message}`);
    throw error;
  }
  return { code, ranProgram: true };
}

function relative(cwd, path) {
  if (!path.startsWith(cwd + '/')) throw new Error('File is outside the browser project.');
  return path.slice(cwd.length + 1);
}

function projectDirectory(cwd, files) {
  const project = new PreopenDirectory('.', new Map());
  for (const [path, bytes] of files) writeFile(project.dir, '/' + relative(cwd, path), bytes);
  return project;
}

async function executeWasi(job, output) {
  const project = projectDirectory(job.root, job.files);
  mountArchive(project.dir, [[relative(job.root, job.script), job.binary]]);
  const parts = job.cwd === job.root ? [] : relative(job.root, job.cwd).split('/');
  let directory = project.dir;
  for (const part of parts) {
    directory = directory.contents.get(part) ?? directory.create_entry_for_path(part, true).entry;
    if (!(directory instanceof Directory)) throw new Error('Invalid WASI working directory.');
  }
  const mounts = () => [new PreopenDirectory('.', directory.contents), new PreopenDirectory(job.root, project.dir.contents)];
  return runProgram(job.binary, job.scriptArgument, job.programArgs ?? [], project, output, job.stdin, mounts,
    Object.entries({ ...job.environment, PWD: job.cwd }).map(([name, value]) => name + '=' + value));
}

function readSettings({ cwd, files, programArgs }) {
  const file = files.find(([name]) => name === `${cwd}/${BUILD_CONFIG}`);
  const settings = parseBuildConfig(file?.[1]);
  if (programArgs !== undefined) settings.args = programArgs;
  if (settings.args !== undefined && (!Array.isArray(settings.args)
    || settings.args.some(arg => typeof arg !== 'string' || arg.includes('\0')))) {
    throw new Error(`"args" in ${BUILD_CONFIG} must be an array of strings without NUL characters.`);
  }
  return settings;
}

function clangSettings({ cwd, script, files, target }, settings) {
  for (const name of ['sources', 'includeDirectories']) {
    if (settings[name] !== undefined && !Array.isArray(settings[name])) {
      throw new Error(`"${name}" in .zed/browser-build.json must be an array of paths.`);
    }
  }
  const absolute = path => {
    if (!isProjectRelativePath(path)) {
      throw new Error('Use project-relative paths in .zed/browser-build.json.');
    }
    return `${cwd}/${path}`;
  };
  const sources = settings.sources?.map(absolute) ?? [
    script, ...files.map(([path]) => path).filter(path => path !== script && isDefaultClangSource(relative(cwd, path))),
  ];
  const includes = settings.includeDirectories?.map(absolute) ?? [];
  const libraries = clangLibraryPaths(settings, target).map(absolute);
  const filePaths = new Set(files.map(([name]) => name));
  if (!sources.length || sources.some(path => !isClangSource(path) || !filePaths.has(path))) {
    throw new Error('The sources in .zed/browser-build.json must name existing C or C++ files.');
  }
  const missing = libraries.find(path => !filePaths.has(path));
  if (missing) throw new Error(`Library not found in the project: ${relative(cwd, missing)}.`);
  if (settings.linkCxx !== undefined && typeof settings.linkCxx !== 'boolean') {
    throw new Error(`"linkCxx" in ${BUILD_CONFIG} must be true or false.`);
  }
  return {
    sources: [...new Set(sources)], includes: [cwd, ...new Set(includes), `${cwd}/include`], libraries,
    ...clangCompileOptions(settings),
  };
}

async function clangBuild(job, settings, output) {
  const plan = clangSettings(job, settings);
  const usesCpp = Boolean(settings.linkCxx || plan.sources.some(source => !source.endsWith('.c')));
  const versions = await compilerManifest();
  const cache = await ClangObjectCache.open(job.files, [
    versions['clang.wasm.gz'], versions[CLANG_SYSROOTS.get(job.target)],
    job.target === 'linux-x86_64-static' && usesCpp ? versions['linux-x86_64-cxx.tar.gz'] : null,
  ], job.target);
  let result;
  try {
    // Custom linker inputs can reference other files (e.g. thin archives).
    // Let LLD resolve them on each build.
    if (cache && job.target === 'wasi' && !plan.libraries.length) {
      const binary = await cache.lookupProgram(job.cwd, { ...plan, usesCpp }, versions['lld.wasm.gz']);
      if (binary) {
        print(output, 'Reusing linked program');
        result = { binary };
      }
    }
    if (!result) result = await linkClangProject(job, plan, usesCpp, output, cache);
  } finally {
    cache?.close();
  }
  if (!result.binary) return result;
  return runProgram(result.binary, relative(job.cwd, job.script), settings.args ?? [],
    projectDirectory(job.cwd, job.files), output, job.stdin);
}

async function linkClangProject(job, plan, usesCpp, output, cache) {
  const freestanding = job.target === 'linux-x86_64';
  const linuxStatic = job.target === 'linux-x86_64-static';
  const isNative = freestanding || linuxStatic;
  const { sources, includes, libraries, cStandard, cppStandard, defines } = plan;
  const [[clang, linker, sdk], cxx] = await Promise.all([
    loadClangToolchain(job.target),
    linuxStatic && usesCpp ? loadClangAsset('linux-x86_64-cxx.tar.gz', loadArchive) : null,
  ]);
  const root = new PreopenDirectory('/', new Map());
  for (const [path, bytes] of job.files) writeFile(root.dir, path, bytes, true);
  if (sdk) mountArchive(root.dir, sdk);
  if (cxx) mountArchive(root.dir, cxx);
  root.dir.create_entry_for_path(CC_OUTPUT.slice(1), true);
  if (freestanding) {
    const startup = `${CC_OUTPUT}/start.c`;
    writeFile(root.dir, startup, linuxStartup, true);
    sources.push(startup);
  }

  cache?.observe(root.dir);
  const diagnostics = clangTerminal(output, job.files);
  const objects = [];
  for (const source of sources) {
    const cpp = !source.endsWith('.c');
    const object = `${CC_OUTPUT}/${objects.length}.o`;
    const target = isNative ? 'x86_64-unknown-linux-musl' : 'wasm32-unknown-wasip1';
    const flags = ['-cc1', '-triple', target, '-emit-obj', '-std=' + (cpp ? cppStandard : cStandard),
      '-x', cpp ? 'c++' : 'c'];
    if (freestanding) {
      flags.push('-fno-builtin', '-ffunction-sections', '-fdata-sections');
    } else if (linuxStatic) {
      const systemHeaders = cpp ? LINUX_CXX_HEADERS : LINUX_HEADERS;
      flags.push('-mrelocation-model', 'static', '-fgnuc-version=4.2.1', '-ffunction-sections', '-fdata-sections');
      if (cpp) flags.push('-fcxx-exceptions', '-fexceptions', '-include', '/linux/libcxx/zig_config.h');
      for (const header of systemHeaders) flags.push('-internal-isystem', header);
    } else {
      if (cpp) flags.push('-internal-isystem', '/wasi/include/c++/v1');
      flags.push('-internal-isystem', '/clang/include', '-internal-isystem', '/wasi/include');
    }
    for (const include of includes) flags.push('-I', include);
    for (const define of defines) flags.push('-D', define);
    const name = source.startsWith(CC_OUTPUT) ? 'Linux startup' : relative(job.cwd, source);
    cache?.begin(source, flags);
    let bytes = await cache?.lookup();
    let hasDiagnostics = false;
    if (bytes) {
      print(output, `Reusing ${name}`);
    } else {
      print(output, `Compiling ${name}`);
      const before = output.total;
      const objectOutput = new ObjectOutput();
      const status = await runTool(clang, ['clang', ...flags, source, '-o', '-'], [root], diagnostics,
        undefined, objectOutput, [], cache).finally(diagnostics.finish);
      if (status) return { code: status };
      bytes = objectOutput.file.data;
      // Recompile sources with diagnostics so warnings are visible on every build.
      hasDiagnostics = output.total !== before;
      if (!hasDiagnostics) await cache?.save(bytes);
    }
    cache?.finishTranslationUnit(hasDiagnostics);
    writeFile(root.dir, object, bytes);
    objects.push(object);
  }

  const binary = `${CC_OUTPUT}/${isNative ? 'program.elf' : 'program.wasm'}`;
  let link;
  if (freestanding) {
    link = ['ld.lld', '-m', 'elf_x86_64', '-static', '--gc-sections', '-e', '_start', ...objects, ...libraries];
  } else if (linuxStatic) {
    const cxxRuntime = usesCpp ? ['/linux/lib/libc++.a', '/linux/lib/libc++abi.a', '/linux/lib/libunwind.a'] : [];
    link = ['ld.lld', '-m', 'elf_x86_64', '-static', '--gc-sections', '--eh-frame-hdr',
      '/linux/lib/crt1.o', ...objects, ...libraries, '--start-group', ...cxxRuntime,
      '/linux/lib/libc.a', '/linux/lib/libzigc.a', '/linux/lib/libcompiler_rt.a', '--end-group'];
  } else {
    link = ['wasm-ld', '-z', 'stack-size=1048576', '/wasi/lib/crt1-command.o', ...objects, ...libraries,
      ...(usesCpp ? ['/wasi/lib/libc++.a', '/wasi/lib/libc++abi.a'] : []),
      '/wasi/lib/libm.a', '/wasi/lib/libc.a', '/wasi/lib/libclang_rt.builtins.a'];
  }
  print(output, 'Linking');
  const beforeLink = output.total;
  const status = await runTool(linker, [...link, '-o', binary], [root], output);
  if (status) return { code: status };
  const data = root.dir.contents.get(CC_OUTPUT.slice(1)).contents.get(binary.split('/').pop())?.data;
  if (!data?.length) throw new Error('Linker produced no executable.');
  if (isNative) {
    const artifact = data.slice();
    output.flush();
    postMessage({ artifact }, [artifact.buffer]);
    return { code: 0 };
  }
  if (output.total === beforeLink) await cache?.saveProgram(data);
  return { binary: data };
}

async function zigBuild(job, settings, output) {
  const [compiler, sdk] = await Promise.all([loadModule('zig.wasm.gz'), loadArchive('zig-sdk.tar.gz')]);
  const project = projectDirectory(job.cwd, job.files);
  const lib = new PreopenDirectory('/lib', new Map());
  for (const [path, bytes] of sdk) {
    if (path === 'compiler_rt.o') writeFile(project.dir, '/.zed-compiler-rt.o', bytes, true);
    else if (path.startsWith('lib/')) writeFile(lib.dir, path.slice(3), bytes, true);
  }
  const source = './' + relative(job.cwd, job.script);
  print(output, `Compiling ${source.slice(2)}`);
  const status = await runTool(compiler, ['zig', 'build-exe', source, '.zed-compiler-rt.o',
    '-fno-compiler-rt', '-fno-ubsan-rt', '-femit-bin=.zed-output.wasm'],
  [project, lib, new PreopenDirectory('/cache', new Map())], output);
  if (status) return { code: status };
  const data = project.dir.contents.get('.zed-output.wasm')?.data;
  if (!data?.length) throw new Error('Zig produced no executable.');
  return runProgram(data, source, settings.args ?? [], project, output, job.stdin);
}

async function rustBuild(job, settings, output) {
  const project = projectDirectory(job.cwd, job.files);
  const source = job.target === 'cargo-info' && !job.script ? undefined : relative(job.cwd, job.script);
  const { checkRustFile, compileCargo, findCargoManifest } = await import('./cargo.js?v=cargo-rustc-1');
  const manifest = source && findCargoManifest(project.dir, source);
  let resolvedLock;
  const onLockfile = (path, bytes) => {
    resolvedLock = [job.cwd + '/' + path, bytes];
    const original = job.files.find(([name]) => name === `${job.cwd}/${path}`)?.[1];
    if (original?.length === bytes.length && bytes.every((byte, index) => byte === original[index])) return;
    postMessage({ cargoLockfile: { path, bytes, original } });
  };
  async function buildCargo(options) {
    const workingDirectory = job.cargoDirectory
      ? (job.cargoDirectory === job.cwd ? '' : relative(job.cwd, job.cargoDirectory))
      : (manifest ?? '').split('/').slice(0, -1).join('/');
    const result = await compileCargo(project.dir, manifest, source, output, { ...options, workingDirectory, onLockfile, environment: job.environment });
    if (result.buildOutput) {
      try {
        const { saveRegistry } = await import('../rust/registry-cache.js?v=registry-output-1');
        const directory = workingDirectory ? job.cwd + '/' + workingDirectory : job.cwd;
        await saveRegistry(job.cwd, job.files, resolvedLock, result.buildOutput, directory);
      } catch { /* Cargo and the running language server still work without persistent storage. */ }
    }
    return result;
  }
  if (job.target === 'cargo-add' || job.target === 'cargo-remove') {
    if (!manifest || !job.programArgs?.length) throw new Error('Choose a Cargo package and a dependency.');
    const action = job.target === 'cargo-add' ? 'add' : 'remove';
    const original = name => job.files.find(([path]) => path === job.cwd + '/' + name)?.[1];
    const { cargoDependencyArgs } = await import('./cargo-dependencies.js?v=dependency-preview-1');
    const args = cargoDependencyArgs(action, job.programArgs, job.cwd, job.cargoDirectory ?? job.cwd);
    const { code, manifests, lockfile } = await buildCargo({ dependencyEdit: { action, args } });
    if (manifests) postMessage({
      cargoManifests: manifests,
      lockfile: lockfile && { ...lockfile, original: original(lockfile.path) },
    });
    return { code };
  }
  if (['cargo-tree', 'cargo-info', 'cargo-metadata', 'cargo-locate-project', 'cargo-pkgid', 'cargo-fetch', 'cargo-update', 'cargo-generate-lockfile'].includes(job.target)) {
    if (!manifest && job.target !== 'cargo-info') throw new Error('No Cargo.toml in this file’s project.');
    const args = job.programArgs ?? [];
    return buildCargo(job.target === 'cargo-tree' ? { treeArgs: args } : { registryCommand: { name: job.target.slice('cargo-'.length), args, root: job.cwd } });
  }
  if (job.target === 'clippy') {
    print(output, `Checking ${manifest ?? source} with Clippy`);
    const { code, diagnostics, buildOutput } = manifest
      ? await buildCargo({ clippy: true, clippyArgs: job.programArgs })
      : await checkRustFile(project.dir, source, output, job.programArgs);
    if (diagnostics) {
      const { cargoDiagnostics } = await import('./rust-diagnostics.js?v=related-members-1');
      postMessage({ diagnosticSource: 'clippy', cargoDiagnostics: await cargoDiagnostics(job.cwd, job.files, diagnostics),
        buildOutput: code === 0 ? buildOutput : undefined });
    }
    return { code };
  }
  if (manifest) {
    const checkOnly = job.target === 'cargo-check';
    print(output, `${checkOnly ? 'Checking' : 'Building'} ${manifest} with Cargo`);
    const buildOnly = checkOnly || job.target === 'cargo-build' || job.target === 'cargo-rustc';
    const isRun = job.target === 'cargo-run' || (job.target === 'wasi' && job.cargoDirectory);
    let task;
    if (isRun) {
      task = {
        command: 'run',
        // Older terminal sessions send only application arguments with the WASI target.
        args: job.target === 'wasi' ? ['--', ...(settings.args ?? [])] : job.programArgs ?? [],
      };
    } else if (job.target === 'cargo-rustc') {
      task = { command: 'rustc', args: job.programArgs ?? [] };
    } else if (job.target === 'cargo-test' || job.target === 'cargo-bench') {
      task = {
        command: job.target.slice('cargo-'.length), args: job.programArgs ?? [],
        execute: async (binary, name, args, mounts, env) =>
          (await runProgram(binary, name, args, project, output, job.stdin, mounts, env)).code,
      };
    }
    const { code, binary, executable, testMounts, benchmark, buildOutput, diagnostics, invocation, cargoArtifacts } =
      await buildCargo({ buildOnly, checkOnly, buildArgs: buildOnly ? job.programArgs : undefined, task });
    const { cargoDiagnostics } = await import('./rust-diagnostics.js?v=related-members-1');
    postMessage({ cargoDiagnostics: await cargoDiagnostics(job.cwd, job.files, diagnostics ?? []) });
    if (buildOutput) postMessage({ buildOutput });
    if (invocation) {
      return runProgram(invocation.binary, invocation.name, invocation.args, project, output, job.stdin, invocation.mounts, invocation.env);
    }
    if (cargoArtifacts) {
      if (cargoArtifacts.named) {
        const originals = new Map(job.files);
        cargoArtifacts.named = cargoArtifacts.named.map(([path, bytes]) => [path, bytes, originals.get(job.cwd + '/' + path)]);
      }
      return { code, cargoArtifacts };
    }
    if (code || buildOnly || task) return { code };
    return runProgram(binary, executable, benchmark ? [...(settings.args ?? []), '--bench'] : settings.args ?? [],
      project, output, job.stdin, testMounts);
  }
  if (['cargo-build', 'cargo-rustc', 'cargo-check', 'cargo-test', 'cargo-bench', 'cargo-run'].includes(job.target)) throw new Error('No Cargo.toml in this file’s project.');
  const { compileRust } = await import('./rustc.js?v=rust-output-1');
  print(output, `Compiling ${source}`);
  const { code, binary, diagnostics } = await compileRust(project.dir, source, output);
  const { cargoDiagnostics } = await import('./rust-diagnostics.js?v=related-members-1');
  postMessage({ diagnosticSource: 'rustc:' + source,
    cargoDiagnostics: await cargoDiagnostics(job.cwd, job.files, diagnostics, '/project') });
  if (code) return { code };
  return runProgram(binary, source, settings.args ?? [], project, output, job.stdin);
}

self.addEventListener('message', async ({ data: job }) => {
  if (job.type === 'prepare-clang') {
    if (CLANG_TARGETS.includes(job.target)) {
      // A build reports any toolchain error once it receives the project files.
      const prepare = job.target === 'wasi' && globalThis.indexedDB
        ? compilerManifest()
        : loadClangToolchain(job.target);
      await prepare.catch(() => {});
    }
    return;
  }
  const output = new TerminalOutput();
  try {
    if (job.command === 'browser-wasi') {
      const result = await executeWasi(job, output);
      output.flush();
      postMessage(result);
      return;
    }
    const settings = job.target === 'clippy' || job.target?.startsWith('cargo-') ? {} : readSettings(job);
    const build = BROWSER_COMPILERS.get(job.command);
    if (!build) throw new Error('Unsupported browser compiler.');
    const result = await build(job, settings, output);
    output.flush();
    const artifacts = result.cargoArtifacts;
    const buffers = artifacts && [...artifacts.files, ...(artifacts.named ?? [])].map(([, bytes]) => bytes.buffer);
    postMessage(result, buffers ? [...new Set(buffers)] : []);
  } catch (error) {
    output.flush();
    postMessage({ error: error.message });
  } finally {
    if (job.command !== 'browser-cc' || !job.reusableClang) self.close();
  }
});

const BROWSER_COMPILERS = new Map([
  ['browser-cc', clangBuild],
  ['browser-zig', zigBuild],
  ['browser-rust', rustBuild],
]);
