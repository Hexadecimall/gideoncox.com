import { Directory, OpenDirectory, PreopenDirectory, wasi } from '../rust/wasi/index.js';
import { mountArchive, writeFile } from '../terminal-wasi.js?v=archive-mount-1';
import { loadArchive, loadBytes, loadModule } from './assets.js?v=libtest-1';
import { collectDiagnostics, rustTerminalOutput } from './rust-output.js?v=cargo-rustc-1';
import { MAX_TOOL_BYTES } from './cargo-imports.js?v=registry-1';
import { CargoRegistry, offlineCargoRegistry } from './cargo-registry.js?v=offline-1';
import { cargoNetworkOptions, resolveCargoPath } from './cargo-dependencies.js?v=dependency-preview-1';
import { loadRustToolchain, RUST_ENV, runRustTool } from './rustc.js?v=registry-mount-1';

import { compilerManifest } from './manifest.js';
import { CargoAnalysis } from './cargo-analysis.js?v=registry-output-1';

const PROJECT = '/workspace';
const BUILD = '/build';
const TARGET = 'wasm32-wasip1';
const HOST = 'wasm32-wasip1-threads';
const CARGO = '/toolchain/bin/cargo';
const RUSTC = '/toolchain/bin/rustc';
const WASI_RUNNER = '/toolchain/bin/wasi-runner';
const CLIPPY = 'clippy-driver.wasm.gz';
const REGISTRY_SOURCE = '/cargo-home/registry/src/';
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const CARGO_ENV = [
  'HOME=/cargo-home', 'CARGO_HOME=/cargo-home', `PWD=${PROJECT}`, 'TMPDIR=/tmp',
  'PATH=/toolchain/bin', `RUSTC=${RUSTC}`, `CARGO=${CARGO}`,
  'CARGO_BUILD_JOBS=1', 'CARGO_INCREMENTAL=0', 'CARGO_CACHE_AUTO_CLEAN_FREQUENCY=never',
];

function lookup(root, path) {
  let entry = root;
  for (const segment of path.split('/').filter(Boolean)) {
    if (!(entry instanceof Directory) || segment === '.' || segment === '..') return;
    entry = entry.contents.get(segment);
  }
  return entry;
}

export function findCargoManifest(directory, source) {
  const parts = source.split('/');
  parts.pop();
  while (parts.length) {
    const path = `${parts.join('/')}/Cargo.toml`;
    if (lookup(directory, path)?.data) return path;
    parts.pop();
  }
  if (lookup(directory, 'Cargo.toml')?.data) return 'Cargo.toml';
}

function readlink(path) {
  const { ret } = this.path_lookup(path, 0);
  // The project snapshot has files and directories. WASI libc realpath
  // expects EINVAL when an existing entry is not a symbolic link.
  return { ret: ret || wasi.ERRNO_INVAL, data: null };
}

function openPath(...args) {
  const result = OpenDirectory.prototype.path_open.call(this, ...args);
  if (result.fd_obj instanceof OpenDirectory) {
    result.fd_obj.path_readlink = readlink;
    result.fd_obj.path_open = openPath;
    if (this.prepare_path) result.fd_obj.prepare_path = this.prepare_path;
  }
  return result;
}

function mount(name, directory, prepare) {
  const preopen = new PreopenDirectory(name, new Map());
  preopen.dir = directory;
  preopen.path_readlink = readlink;
  preopen.path_open = openPath;
  if (prepare) preopen.prepare_path = prepare;
  return preopen;
}

function capture(limit = MAX_TOOL_BYTES) {
  const chunks = [];
  let length = 0;
  let truncated = false;
  return {
    write(bytes) {
      const remaining = limit - length;
      if (bytes.length > remaining) truncated = true;
      if (remaining <= 0) return;
      const chunk = bytes.slice(0, remaining);
      chunks.push(chunk);
      length += chunk.length;
    },
    take() {
      if (truncated) throw new Error('Cargo tool output exceeded the buffer limit.');
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return bytes;
    },
  };
}

function processEnvironment(entries, cwd, compiler) {
  const values = [...CARGO_ENV, ...entries, ...(compiler ? RUST_ENV : [])];
  const env = new Map(values.map(pair => [pair.split('=', 1)[0], pair]));
  env.set('PWD', `PWD=${cwd}`);
  // The WASI port uses in-process LLD. Its std::env::split_paths panics
  // when the driver tries to read a native linker search path.
  if (compiler) env.delete('PATH');
  return [...env.values()];
}

function failure(message, code = 1) {
  return { code, stdout: [], stderr: Array.from(ENCODER.encode(message + '\n')) };
}

async function runProcess(wasmModule, root, request, args, versionProbe = false) {
  const cwd = request.cwd || PROJECT;
  const directory = lookup(root, cwd);
  if (!(directory instanceof Directory) || (cwd !== PROJECT && !cwd.startsWith(PROJECT + '/')
    && !cwd.startsWith(REGISTRY_SOURCE))) {
    return failure('Cargo subprocess working directory is outside the project and Cargo registry.');
  }

  const out = capture();
  const err = capture();
  let code;
  try {
    code = await runRustTool({
      wasmModule, args, env: processEnvironment(request.env, cwd, request.program === RUSTC),
      stdin: request.stdin,
      directories: [mount('.', directory), ...[PROJECT, BUILD, '/sysroot', '/tmp', '/cargo-home']
        .map(name => mount(name, lookup(root, name)))],
      stdout: out.write, stderr: err.write,
    });
  } catch (error) {
    const stderr = DECODER.decode(err.take());
    if (versionProbe && stderr.includes('Failed finding sysroot: "current_dll_path not supported"')) {
      // The driver writes its version and host before a failing optional
      // LLVM version query. Cargo requires only the fields already emitted.
      const stdout = out.take();
      if (/^rustc [^\n]+\nbinary: rustc\n[\s\S]*\nhost: wasm32-wasip1-threads\nrelease: [^\n]+\n$/
        .test(DECODER.decode(stdout))) return { code: 0, stdout: Array.from(stdout), stderr: [] };
    }
    if (!stderr) return failure(error.message);
    code = 1;
  }
  return { code, stdout: Array.from(out.take()), stderr: Array.from(err.take()) };
}

async function loadCompilerQueries() {
  const manifest = await compilerManifest();
  const version = manifest['rustc.wasm.gz'] + '-' + manifest['rust-sysroot.tar.gz'];
  const { toolchain, queries } = await import(`./rustc-queries.js?v=${version}`);
  return Object.entries(toolchain).every(([name, digest]) => manifest[name] === digest) ? queries : [];
}

function rustcOption(args, name) {
  const index = args.indexOf(name);
  const prefix = name + '=';
  return index === -1
    ? args.find(arg => arg.startsWith(prefix))?.slice(prefix.length)
    : args[index + 1];
}

async function runCompiler(compiler, root, request, loadHostLibraries, command = [RUSTC]) {
  const versionProbe = request.args.length === 1 && request.args[0] === '-vV';
  const args = [...command, ...request.args];
  if (!versionProbe) {
    args.push('--sysroot', '/sysroot', '-Zthreads=1', '-Ccodegen-units=1');
    const target = rustcOption(request.args, '--target');
    if ((!target || target === HOST) && rustcOption(request.args, '--emit')) {
      await loadHostLibraries();
      args.push('-Clinker=wasm-ld', '-Clinker-flavor=wasm-ld');
      if (rustcOption(request.args, '--crate-type') === 'bin') {
        args.push('-Clink-arg=--wrap=__main_void',
          `-Clink-arg=/sysroot/lib/rustlib/${HOST}/lib/self-contained/cargo-build-start.o`);
      }
    }
  }
  return runProcess(compiler, root, request, args, versionProbe);
}

// Keep Cargo's package and target selection. rustdoc is a separate toolchain.
// Cargo selects packages, targets, and features. The browser owns the toolchain,
// output directory, and diagnostic protocol.
function buildArguments(args) {
  const switches = ['--workspace', '--all', '--all-features', '--no-default-features', '--release',
    '--lib', '--bins', '--examples', '--tests', '--benches', '--all-targets', '--keep-going', '--locked', '--offline', '--frozen'];
  const withValue = ['--package', '-p', '--exclude', '--features', '-F', '--bin', '--example', '--test', '--bench', '--profile', '--config'];
  const options = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--help' || argument === '-h') return ['--help'];
    if (switches.includes(argument)) {
      options.push(argument);
      continue;
    }
    const attached = /^(-[pF])=?(.+)$/.exec(argument);
    const equals = argument.indexOf('=');
    const flag = attached?.[1] ?? (equals < 0 ? argument : argument.slice(0, equals));
    const inline = attached?.[2] ?? (equals < 0 ? undefined : argument.slice(equals + 1));
    if (!withValue.includes(flag)) throw new Error(`Unsupported browser build option: ${flag}`);
    const value = inline ?? args[++index];
    if (!value || value.startsWith('-')) throw new Error(`${flag} requires a value.`);
    options.push(flag, value);
  }
  return options;
}

function clippyArguments(args) {
  const separator = args.indexOf('--');
  const options = buildArguments(separator < 0 ? args : args.slice(0, separator));
  const lints = [];
  for (let i = separator < 0 ? args.length : separator + 1; i < args.length; i++) {
    const flag = args[i];
    if (/^(-[AWDF]|--(allow|warn|deny|forbid|force-warn))$/.test(flag)) {
      const name = args[++i];
      if (!name || name.startsWith('-')) throw new Error(`${flag} requires a lint name.`);
      lints.push(flag, name);
    } else if (/^(-[AWDF][\w:]|--(allow|warn|deny|forbid|force-warn)=.)/.test(flag)) {
      lints.push(flag);
    } else {
      throw new Error(`Unsupported browser Clippy lint option: ${flag}`);
    }
  }
  return { options, lints };
}

function testArguments(args) {
  const separator = args.indexOf('--');
  const options = separator < 0 ? args : args.slice(0, separator);
  const harness = separator < 0 ? [] : args.slice(separator);
  const targets = ['--lib', '--bin', '--bins', '--test', '--tests', '--example', '--examples', '--bench', '--benches', '--all-targets'];
  if (options.includes('--help') || options.includes('-h')) return ['--help'];
  if (options.includes('--doc')) {
    throw new Error('Documentation tests require rustdoc, which is unavailable in the browser.');
  }
  const explicitTargets = options.some(option => targets.includes(option.split('=', 1)[0]));
  return [...(explicitTargets ? [] : ['--tests']), ...options, ...harness];
}

async function runBuildScript(root, request) {
  const path = request.program;
  const name = path.slice(BUILD.length + 1);
  // Cargo's build-script aliases can omit the .wasm suffix. Resolve either
  // spelling only inside the compiler's temporary build tree.
  if (!path.startsWith(BUILD + '/') || !/^[^/]+\/build\/[^/]+\/build[-_]script[-_][^/]+$/.test(name)) {
    return failure(`Cargo subprocess ${path} is unavailable in this browser build.`, 127);
  }
  const binary = (lookup(root, path) ?? lookup(root, path + '.wasm'))?.data;
  if (!binary?.length || binary.length > 16 * 1024 * 1024) {
    return failure(`Cargo build script executable is missing or exceeds 16 MB: ${path}`, 126);
  }
  const module = await WebAssembly.compile(binary);
  return runProcess(module, root, request, [path, ...request.args]);
}

function packageTarget(metadata, manifest, source, { check = false } = {}) {
  const packages = metadata.packages.filter(item => metadata.workspace_members.includes(item.id));
  const member = packages.find(item => item.manifest_path === manifest);
  const scope = member ? [member] : packages.filter(pkg => metadata.workspace_default_members.includes(pkg.id));
  const binaries = [];
  for (const pkg of scope) {
    for (const target of pkg.targets) {
      if (target.src_path === source && ['test', 'bench'].includes(target.kind[0])) {
        return { pkg, target, kind: target.kind[0] };
      }
      if (target.kind.includes('example') && target.src_path === source) {
        if (!check && !target.crate_types.includes('bin')) throw new Error('This Cargo example builds a library.');
        return { pkg, target, kind: 'example' };
      }
      if (target.kind.includes('bin')) {
        const binary = { pkg, target, kind: 'bin' };
        if (target.src_path === source) return binary;
        binaries.push(binary);
      }
    }
  }
  if (check) return;
  const preferred = scope.length === 1 && binaries.find(({ target }) => target.name === scope[0].default_run);
  if (preferred) return preferred;
  if (binaries.length === 1) return binaries[0];
  throw new Error(binaries.length
    ? 'Open the entry file of the Cargo binary or example to run.'
    : 'Open an executable example or add a binary target to this Cargo project.');
}

function messages(bytes, compilerOutput) {
  const result = [];
  for (const line of DECODER.decode(bytes).split(/(?<=\n)/)) {
    if (line.startsWith('{')) {
      try {
        const item = JSON.parse(line);
        if (!compilerOutput || item.reason) {
          result.push(item);
          continue;
        }
      } catch (error) {
        if (!compilerOutput) throw error;
      }
    }
    // A compiler query can print ordinary text or JSON alongside Cargo messages.
    if (compilerOutput && line) compilerOutput.write(ENCODER.encode(line));
  }
  return result;
}

function buildScriptOutput(root, cargoMessages) {
  const manifests = new Map();
  const scriptOutputs = new Map();
  for (const message of cargoMessages) {
    if (message.reason === 'compiler-artifact' && message.manifest_path?.startsWith(PROJECT + '/')) {
      manifests.set(message.package_id, message.manifest_path.slice(PROJECT.length + 1));
    } else if (message.reason === 'build-script-executed' && message.out_dir?.startsWith(BUILD + '/')) {
      if (!scriptOutputs.has(message.package_id) || message.out_dir.startsWith(`${BUILD}/${TARGET}/`)) {
        scriptOutputs.set(message.package_id, message);
      }
    }
  }
  const packages = [];
  let remainingBytes = 4 * 1024 * 1024;
  let remainingFiles = 1024;
  function copyFiles(directory, prefix, files) {
    for (const [name, entry] of directory.contents) {
      if (!remainingFiles || remainingBytes <= 0) break;
      const path = prefix + name;
      if (entry instanceof Directory) copyFiles(entry, path + '/', files);
      else if (entry.data && entry.data.length <= remainingBytes) {
        files.push([path, entry.data]);
        remainingFiles--;
        remainingBytes -= entry.data.length;
      }
    }
  }
  for (const message of scriptOutputs.values()) {
    const manifest = manifests.get(message.package_id);
    const out = lookup(root, message.out_dir);
    if (!manifest || !(out instanceof Directory)) continue;
    const files = [];
    copyFiles(out, '', files);
    packages.push({ manifest, outDir: message.out_dir, cfg: message.cfgs, env: message.env, files });
  }
  return { manifests: [...new Set(manifests.values())], packages };
}

function compilerWorkspace(directory, sysroot) {
  return new Directory(new Map([
    ['workspace', directory], ['sysroot', sysroot?.dir ?? new Directory(new Map())], ['build', new Directory(new Map())],
    ['tmp', new Directory(new Map())], ['cargo-home', new Directory(new Map())],
  ]));
}

// Cargo owns artifact names, including custom profiles, examples and test harnesses.
function compilerEmits(task) {
  const kinds = new Map();
  if (task?.command !== 'rustc') return kinds;
  const separator = task.args.indexOf('--');
  if (separator < 0) return kinds;
  for (let i = separator + 1; i < task.args.length; i++) {
    const arg = task.args[i];
    let value;
    if (arg === '--emit') value = task.args[++i];
    else if (arg.startsWith('--emit=')) value = arg.slice('--emit='.length);
    if (!value) continue;
    for (const spec of value.split(',')) {
      const equal = spec.indexOf('=');
      if (equal < 0) kinds.set(spec, undefined);
      else kinds.set(spec.slice(0, equal), spec.slice(equal + 1));
    }
  }
  return kinds;
}

function workspaceArtifacts(project, cargoMessages, root, emittedFiles) {
  const members = new Set(project.workspace_members);
  const files = new Map(emittedFiles);
  for (const message of cargoMessages) {
    if (message.reason !== 'compiler-artifact' || !members.has(message.package_id)) continue;
    for (const path of message.filenames) {
      if (!path.startsWith(BUILD + '/' + TARGET + '/') || !/\.(?:wasm|rlib|a)$/.test(path)) continue;
      const bytes = lookup(root, path)?.data;
      if (!bytes?.length) throw new Error(`Could not read Cargo artifact ${path}.`);
      files.set(path.slice(BUILD.length + 1), bytes);
    }
  }
  if (project.workspace_root !== PROJECT && !project.workspace_root.startsWith(PROJECT + '/')) {
    throw new Error('Cargo workspace is outside the open project.');
  }
  return { workspace: project.workspace_root.slice(PROJECT.length + 1), files: [...files] };
}

export async function checkRustFile(directory, source, output, args = []) {
  const { lints } = clippyArguments(args);
  const compiler = await loadRustToolchain(CLIPPY);
  const root = compilerWorkspace(directory, compiler.sysroot);
  const diagnostics = [];
  const result = await runCompiler(compiler.wasmModule, root, {
    program: RUSTC, cwd: PROJECT, env: [`CLIPPY_CONF_DIR=${PROJECT}`],
    args: ['--edition=2021', '--target', TARGET, '-Cpanic=abort', '--emit=metadata',
      '--error-format=json', ...lints, `${PROJECT}/${source}`, '-o', `${BUILD}/program.rmeta`],
  }, undefined, ['clippy-driver']);
  collectDiagnostics(result.stderr, PROJECT, diagnostics);
  const stderr = rustTerminalOutput(output);
  stderr.write(Uint8Array.from(result.stderr));
  stderr.finish();
  return { code: result.code, diagnostics };
}

export async function compileCargo(directory, manifest, source, output, { clippy = false, clippyArgs, buildOnly = false, checkOnly = false, buildArgs = [], workingDirectory = '', treeArgs, registryCommand, dependencyEdit, task, onLockfile, recordCompilerQuery, environment } = {}) {
  const terminalClippy = clippyArgs && clippyArguments(clippyArgs);
  if (terminalClippy?.options.includes('--help')) {
    output.write(ENCODER.encode('Usage: cargo clippy [Cargo options] [-- lint flags]\n'
      + 'Select packages with --workspace or -p, targets with --all-targets or --lib, and features with -F.\n'
      + 'Set lint levels with -A, -W, -D, or -F, for example: cargo clippy --workspace -- -D warnings\n'));
    return { code: 0 };
  }
  const options = terminalClippy?.options ?? (task?.command === 'test' ? testArguments(task.args) : task?.args ?? buildArguments(buildArgs));
  const cargoModule = await loadModule('cargo.wasm.gz');
  const root = compilerWorkspace(directory);
  let deferredCompiler;
  function compilerForSpawn() {
    return deferredCompiler ??= loadRustToolchain(clippy ? CLIPPY : undefined).then(compiler => {
      root.contents.set('sysroot', compiler.sysroot.dir);
      return compiler;
    });
  }
  // Cargo resolves executable paths in its filesystem before calling the worker's spawn hook.
  const usesRunner = task?.command === 'run' || Boolean(task?.execute);
  if (usesRunner) writeFile(root, WASI_RUNNER, [], true);
  writeFile(root, CARGO, [], true);
  writeFile(root, RUSTC, [], true);
  // Cargo emits package IDs and target paths directly from its filesystem.
  // Commands that print paths or package IDs need the same mount path as Zed.
  const queryRoot = ['info', 'metadata', 'locate-project', 'pkgid'].includes(registryCommand?.name)
    ? registryCommand.root : undefined;
  const path = manifest && `${queryRoot ?? PROJECT}/${manifest}`;
  // A snapshot contains files, so the terminal may be in an otherwise empty directory.
  let current = directory;
  let hasConfig = current.contents.has('.cargo');
  for (const name of workingDirectory.split('/').filter(Boolean)) {
    if (name === '.' || name === '..') throw new Error('Invalid Cargo working directory.');
    if (!current.contents.has(name)) current.contents.set(name, new Directory(new Map()));
    current = current.contents.get(name);
    if (!(current instanceof Directory)) throw new Error('Cargo working directory is not a directory.');
    hasConfig ||= current.contents.has('.cargo');
  }
  // Keep the mounted toolchain paths and limits for the Cargo process.
  const inherited = Object.entries(environment ?? {}).filter(([name]) =>
    !CARGO_ENV.some(entry => entry.startsWith(name + '=')) && name !== 'ZED_CARGO_OFFLINE_REGISTRY')
    .map(([name, value]) => name + '=' + value);
  const cwd = (queryRoot ?? PROJECT) + (workingDirectory ? '/' + workingDirectory : '');
  const registry = new CargoRegistry();
  const analysis = new CargoAnalysis();
  const diagnostics = [];
  let testLibrary;
  let hostLibraries;
  const loadHostLibraries = () => hostLibraries ??= loadArchive('rust-host-sysroot.tar.gz').then(archive => {
    mountArchive(root.contents.get('sysroot'), archive);
  });

  let invocation;
  let printed;
  const emittedFiles = new Map();
  const emitKinds = compilerEmits(task);
  const namedFiles = new Map();
  const printRequest = task?.command === 'rustc' && rustcOption(task.args, '--print');
  function collectArtifact({ artifact, emit }, directory) {
    if (!emitKinds.has(emit)) return;
    if (artifact.startsWith(BUILD + '/' + TARGET + '/')) {
      const bytes = lookup(root, artifact)?.data;
      if (bytes) emittedFiles.set(artifact.slice(BUILD.length + 1), bytes);
      return;
    }
    const requested = emitKinds.get(emit);
    if (!requested || requested === '-') return;
    const destination = resolveCargoPath(requested, PROJECT, directory);
    if (resolveCargoPath(artifact, PROJECT, directory) !== destination) return;
    const bytes = lookup(root, destination)?.data;
    if (bytes) namedFiles.set(destination.slice(PROJECT.length + 1), bytes);
  }
  let queryTable;
  async function compilerReply(request) {
    // Release packaging records these replies from the same WASI driver. Custom
    // arguments, environment, or toolchain versions fall through to rustc.
    const query = !clippy && !request.cwd && !request.stdin?.length
      && (request.args[0] === '-vV' || (request.args[0] === '-' && request.args.includes('--print=cfg')));
    if (query && !recordCompilerQuery) {
      queryTable ??= loadCompilerQueries().catch(() => []);
      const key = JSON.stringify([request.args, request.env]);
      const cached = (await queryTable).find(entry => JSON.stringify([entry.args, entry.env]) === key);
      if (cached) {
        return {
          code: 0,
          stdout: Array.from(ENCODER.encode(cached.stdout)),
          stderr: Array.from(ENCODER.encode(cached.stderr)),
        };
      }
    }
    const compiler = await compilerForSpawn();
    // Keep dependency compilation and Cargo's probes in upstream
    // clippy-driver's rustc mode so a check loads only one compiler.
    const lint = clippy && rustcOption(request.args, '--target') === TARGET
      && request.env.some(entry => entry.startsWith('CARGO_PRIMARY_PACKAGE='));
    const command = clippy ? ['clippy-driver', ...(lint ? [] : ['--rustc'])] : undefined;
    if (lint && terminalClippy) request.args.push(...terminalClippy.lints);
    if (request.args.includes('--test') && rustcOption(request.args, '--target') === TARGET) {
      testLibrary ??= loadBytes('libtest.rlib.gz').then(bytes => writeFile(root, '/sysroot/libtest.rlib', bytes, true));
      await testLibrary;
      request.args.push('--extern', 'test=/sysroot/libtest.rlib', '-Cpanic=abort', '-Zpanic-abort-tests');
    }
    analysis.record(request);
    const result = await runCompiler(compiler.wasmModule, root, { ...request, env: [...inherited, ...request.env] }, loadHostLibraries, command);
    // Cargo's WASI exec-replacement path captures the compiler's stdio.
    // Keep the selected query result in case Cargo returns without relaying it.
    if (printRequest && !query && rustcOption(request.args, '--print') === printRequest) {
      printed = result;
    }
    const directory = request.cwd || PROJECT;
    if (directory === PROJECT || directory.startsWith(PROJECT + '/')) {
      const primary = emitKinds.size && request.env.some(entry => entry.startsWith('CARGO_PRIMARY_PACKAGE='));
      collectDiagnostics(result.stderr, directory, diagnostics, primary ? item => collectArtifact(item, directory) : undefined);
    }
    if (query && result.code === 0 && recordCompilerQuery) {
      recordCompilerQuery({
        args: request.args, env: request.env,
        stdout: DECODER.decode(Uint8Array.from(result.stdout)),
        stderr: DECODER.decode(Uint8Array.from(result.stderr)),
      });
    }
    return result;
  }

  let offline;
  const mounts = () => [mount('.', current), ...(queryRoot ? [mount(queryRoot, directory)] : []),
    mount('/', root, offline?.prepare)];
  const cargoCommand = task?.command ?? registryCommand?.name ?? dependencyEdit?.action ?? (treeArgs ? 'tree' : 'build');
  const network = cargoNetworkOptions(cargoCommand, task?.args ?? registryCommand?.args ?? dependencyEdit?.args ?? treeArgs ?? options);
  if (!network.offline && (hasConfig || network.config.length || environment?.CARGO_NET_OFFLINE !== undefined)) {
    // Ask the bundled Cargo for the merged value, including project and command-line overrides.
    const value = capture();
    const status = await runRustTool({
      wasmModule: cargoModule, args: [CARGO, '-Zunstable-options', '-C', cwd, 'config', 'get',
        'net.offline', '--format=json-value', ...network.config], env: [...CARGO_ENV, ...inherited], directories: mounts(),
      stdout: value.write, stderr: () => {}, spawn: () => failure('Unexpected Cargo config subprocess.'),
    });
    network.offline = status === 0 && DECODER.decode(value.take()).trim() === 'true';
  }
  if (network.offline) {
    offline = await offlineCargoRegistry();
    root.contents.set('browser-registry', offline.directory);
    // Project source replacements override this default in Cargo home.
    writeFile(root, '/cargo-home/config.toml', ENCODER.encode(
      '[source.crates-io]\nreplace-with="browser-cache"\n'
      + '[source.browser-cache]\nlocal-registry="/browser-registry"\n'), true);
  }
  const cargo = async ([subcommand, ...args], writeStdout) => {
    const stdout = writeStdout ? undefined : capture(2 * MAX_TOOL_BYTES);
    const stderr = rustTerminalOutput(output);
    const code = await runRustTool({
      wasmModule: cargoModule, args: [CARGO, '-Zunstable-options', '-C', cwd, subcommand,
        ...(path && subcommand !== 'info' ? ['--manifest-path', path] : []), ...args],
      env: [...CARGO_ENV, ...inherited, ...(usesRunner ? [`CARGO_TARGET_WASM32_WASIP1_RUNNER=${WASI_RUNNER}`] : []),
        ...(offline ? ['ZED_CARGO_OFFLINE_REGISTRY=/browser-registry'] : [])],
      directories: mounts(),
      stdout: writeStdout ?? stdout.write,
      stderr: stderr.write,
      spawn: async request => {
        try {
          if (request.kind === 'registry') return await registry.begin(request);
          if (request.kind === 'registry-chunk') return registry.chunk(request);
          if (request.program === RUSTC) return await compilerReply(request);
          request.env = [...inherited, ...request.env];
          if (usesRunner && request.program === WASI_RUNNER) {
            const [program, ...args] = request.args;
            // Cargo run may spell its artifact relative to the WASI process root.
            const binaryPath = program?.startsWith('build/') ? '/' + program : program;
            const binary = binaryPath?.startsWith(BUILD + '/') && lookup(root, binaryPath)?.data;
            const runDirectory = task.command === 'run' ? cwd : request.cwd || PROJECT;
            if (runDirectory !== PROJECT && !runDirectory.startsWith(PROJECT + '/')) return failure('Invalid Cargo working directory.');
            const programDirectory = lookup(root, runDirectory);
            if (!binary?.length || !(programDirectory instanceof Directory)) return failure('Invalid Cargo executable or directory.');
            const mounts = () => [mount('.', programDirectory), mount(PROJECT, directory)];
            if (task.command === 'run') {
              // Cargo hands off a single executable. Finish processing compiler
              // diagnostics before starting it and let its exit code reach the shell.
              invocation = { binary, name: binaryPath, args, mounts, env: request.env };
              return { code: 0, stdout: [], stderr: [] };
            }
            const code = await task.execute(binary, binaryPath, args, mounts, request.env);
            return { code, stdout: [], stderr: [] };
          }
          return await runBuildScript(root, request);
        }
        catch (error) { return failure(error.message); }
      },
    }).finally(stderr.finish);
    return { code, stdout: stdout?.take() };
  };

  if (options[0] === '--help' || options[0] === '-h' || (treeArgs ?? registryCommand?.args)?.some(arg => arg === '--help' || arg === '-h')) {
    const subcommand = task?.command ?? registryCommand?.name ?? (treeArgs ? 'tree' : checkOnly ? 'check' : 'build');
    return cargo([subcommand, '--help'], bytes => output.write(bytes));
  }
  if (queryRoot) {
    // Stream the graph directly. Registry workspaces can produce several megabytes of JSON.
    const result = await cargo([registryCommand.name, ...registryCommand.args], bytes => output.write(bytes));
    const resolvesWorkspace = registryCommand.name === 'info' ||
      (registryCommand.name === 'metadata' && !registryCommand.args.includes('--no-deps'));
    if (manifest && resolvesWorkspace && !result.code) {
      const location = await cargo(['locate-project', '--workspace', '--message-format', 'plain']);
      const workspaceManifest = DECODER.decode(location.stdout).trim();
      if (!location.code && workspaceManifest.startsWith(queryRoot + '/') && workspaceManifest.endsWith('/Cargo.toml')) {
        const workspace = workspaceManifest.slice(queryRoot.length + 1, -'Cargo.toml'.length);
        const lock = workspace + 'Cargo.lock';
        const bytes = lookup(directory, lock)?.data;
        if (bytes) onLockfile?.(lock, bytes);
      }
    }
    return { code: result.code };
  }
  // Native Cargo validates the preview inside the snapshot. No project writes are needed.
  if (dependencyEdit?.args.some(arg => arg === '--dry-run' || arg === '-n')) {
    return cargo([dependencyEdit.action, ...dependencyEdit.args], bytes => output.write(bytes));
  }
  const metadata = await cargo(['metadata', '--no-deps', '--format-version', '1']);
  if (metadata.code) return { code: metadata.code };
  const project = messages(metadata.stdout).find(entry => Array.isArray(entry.packages));
  if (!project) throw new Error('Cargo did not return workspace metadata.');
  function saveLockfile() {
    const lockPath = `${project.workspace_root}/Cargo.lock`;
    if (!lockPath.startsWith(PROJECT + '/')) return;
    const bytes = lookup(root, lockPath)?.data;
    if (bytes) onLockfile?.(lockPath.slice(PROJECT.length + 1), bytes);
  }
  if (registryCommand) {
    const { name, args } = registryCommand;
    const result = await cargo([name, ...args], bytes => output.write(bytes));
    if (!result.code && !args.includes('--dry-run')) saveLockfile();
    return { code: result.code };
  }
  if (treeArgs) {
    // Show dependencies for the same target as Build, unless the caller selects another.
    const hasTarget = treeArgs.some(arg => arg === '--target' || arg.startsWith('--target='));
    const args = hasTarget ? treeArgs : ['--target', TARGET, ...treeArgs];
    const result = await cargo(['tree', ...args], bytes => output.write(bytes));
    saveLockfile();
    return { code: result.code };
  }
  if (dependencyEdit) {
    const { action, args } = dependencyEdit;
    // Cargo resolves package specs and may also edit an inherited workspace dependency.
    const paths = new Set([project.workspace_root + '/Cargo.toml', ...project.packages.map(pkg => pkg.manifest_path)]);
    const originals = new Map();
    for (const path of paths) {
      if (path.startsWith(PROJECT + '/')) originals.set(path, lookup(root, path).data.slice());
    }
    const result = await cargo([action, ...args]);
    if (result.code) return { code: result.code };
    const manifests = [];
    for (const [path, original] of originals) {
      const bytes = lookup(root, path).data;
      if (bytes.length !== original.length || bytes.some((byte, i) => byte !== original[i])) {
        manifests.push({ path: path.slice(PROJECT.length + 1), bytes, original });
      }
    }
    const lock = lookup(root, project.workspace_root + '/Cargo.lock')?.data;
    return {
      code: 0, manifests,
      lockfile: lock && { path: (project.workspace_root + '/Cargo.lock').slice(PROJECT.length + 1), bytes: lock },
    };
  }
  const selected = buildOnly || task || terminalClippy ? undefined : packageTarget(project, path, `${PROJECT}/${source}`, { check: clippy });
  const harness = ['test', 'bench'].includes(selected?.kind);
  const command = task ? [task.command] : clippy || checkOnly ? ['check'] : harness ? [selected.kind, '--no-run'] : ['build'];
  const build = await cargo([
    ...command,
    ...(selected ? ['--package', selected.pkg.name, '--' + selected.kind, selected.target.name] : []), '--target', TARGET,
    '--target-dir', BUILD, '--message-format=json-render-diagnostics', '-j1',
    ...options,
  ]);
  if (printed && !build.stdout.length) {
    output.write(Uint8Array.from(printed.stdout));
    output.write(Uint8Array.from(printed.stderr));
  }
  let executable;
  const cargoMessages = messages(build.stdout, task?.command === 'rustc' ? output : undefined);
  if (task?.command === 'run' && build.stdout.length && !cargoMessages.length) output.write(build.stdout);
  for (const message of cargoMessages) {
    if (message.reason === 'compiler-message' && message.message.rendered) {
      output.write(ENCODER.encode(message.message.rendered));
    } else if (selected && message.reason === 'compiler-artifact' && message.package_id === selected.pkg.id
      && message.target.name === selected.target.name && message.target.kind.includes(selected.kind)
      && message.executable) {
      executable = message.executable;
    }
  }
  saveLockfile();
  if (build.code) return { code: build.code, diagnostics };
  const buildOutput = buildScriptOutput(root, cargoMessages);
  buildOutput.registry = await analysis.snapshot(cargoMessages, path => lookup(root, path));
  buildOutput.workspace = project.workspace_root;
  if (buildOnly && !checkOnly) {
    const cargoArtifacts = workspaceArtifacts(project, cargoMessages, root, emittedFiles);
    if (namedFiles.size) cargoArtifacts.named = [...namedFiles];
    return { code: 0, diagnostics, buildOutput, cargoArtifacts };
  }
  if (clippy || !selected) return { code: 0, diagnostics, buildOutput, invocation };
  const binary = executable?.startsWith(BUILD + '/') && lookup(root, executable)?.data;
  if (!binary?.length) throw new Error('Cargo produced no WebAssembly executable.');
  // Cargo launches tests in the member's directory. Compiled manifest paths stay absolute.
  const testMounts = harness
    ? () => [mount('.', lookup(root, selected.pkg.manifest_path.slice(0, -'/Cargo.toml'.length))), mount(PROJECT, directory)]
    : undefined;
  return { code: 0, binary, executable: selected.target.name, testMounts, benchmark: selected.kind === 'bench', diagnostics, buildOutput };
}
