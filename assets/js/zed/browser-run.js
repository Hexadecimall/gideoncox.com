import { saveCargoLockfile, saveCargoDependencyEdit, saveCargoOutputs } from './cargo-lockfile.js?v=cargo-rustc-1';
import { createStdin } from '../../../editor/runtime/python/stdin.js';
import { BUILD_CONFIG, CLANG_TARGETS, parseBuildConfig, clangLibraryPaths, isDefaultClangSource, isProjectRelativePath } from '../../../editor/runtime/compiler/build-settings.js?v=clang-build-inputs-1';
import { MAX_PROJECT, describeProjectFile, isLanguageProject, projectFiles, readProjectFile } from './browser-language-server.js?v=clang-build-inputs-1';
import { joinBytes } from './lsp-stream.js';

const PROGRAMS = new Map([
  ['browser-python', { label: 'Python', worker: '/editor/runtime/python/worker.js?v=project-task-1', targets: ['python'] }],
  ['browser-wasi', { label: 'WebAssembly', worker: '/editor/runtime/compiler/worker.js?v=project-task-1', targets: ['wasi-command'] }],
  ['browser-cc', { label: 'Clang', worker: '/editor/runtime/compiler/worker.js?v=clang-build-inputs-1',
    targets: CLANG_TARGETS }],
  ['browser-zig', { label: 'Zig', worker: '/editor/runtime/compiler/worker.js?v=6', targets: ['wasi'] }],
  ['browser-rust', { label: 'Rust', worker: '/editor/runtime/compiler/worker.js?v=cargo-rustc-1', targets: ['wasi', 'clippy', 'cargo-build', 'cargo-test', 'cargo-bench'] }],
]);
const SESSION_PREFIX = 'browser-run:';
const MAX_FILE = 2 * 1024 * 1024;
const INPUT_LIMIT = 8192;
const CLANG_IDLE_MS = 15_000;
const encoder = new TextEncoder();

function projectPath(path, root) {
  return isLanguageProject(path) && path.startsWith(root + '/') && !path.includes('\0')
    && !path.slice(root.length + 1).split('/').some(part => !part || part === '.' || part === '..');
}

async function readBuildInput(zed, root, path, limit, sizeError) {
  const file = await describeProjectFile(zed, root, path).catch(() => undefined);
  if (!file) return;
  if (file.size > limit) throw new Error(sizeError);
  let bytes;
  try { bytes = await file.read(); } catch { return; }
  if (bytes?.byteLength > limit) throw new Error(sizeError);
  return bytes;
}

async function readProject(zed, { cwd: root, script, source, command, target }, running) {
  const inputs = new Map();
  if (source) inputs.set(script, source);
  let reserved = source?.byteLength ?? 0;
  let config;
  if (target === 'wasi' || command === 'browser-cc') {
    const configPath = `${root}/${BUILD_CONFIG}`;
    config = await readBuildInput(zed, root, configPath, MAX_FILE, `${BUILD_CONFIG} exceeds the 2 MB limit.`);
    if (config) {
      inputs.set(configPath, config);
      reserved += config.byteLength;
    }
  }
  let prefer;
  if (command === 'browser-cc') {
    const settings = parseBuildConfig(config);
    const includeDirs = [root + '/include/', ...(Array.isArray(settings.includeDirectories)
      ? settings.includeDirectories.filter(isProjectRelativePath).map(dir => root + '/' + dir + '/') : [])];
    const configured = Array.isArray(settings.sources) ? new Set(settings.sources) : undefined;
    prefer = path => {
      const relative = path.slice(root.length + 1);
      return (configured ? configured.has(relative) : isDefaultClangSource(relative))
        || /\.(?:h|hh|hpp|hxx|h\+\+|inc|inl|ipp|tpp|def)$/i.test(relative)
        || includeDirs.some(dir => path.startsWith(dir));
    };
    const libraries = new Set(clangLibraryPaths(settings, target));
    for (const path of libraries) {
      if (!running()) return [];
      const absolute = `${root}/${path}`;
      const bytes = await readBuildInput(zed, root, absolute, MAX_PROJECT - reserved,
        `Library ${path} exceeds the 16 MB project snapshot budget.`);
      if (!bytes) throw new Error(`Could not read library ${path} in the project.`);
      reserved += bytes.byteLength;
      inputs.set(absolute, bytes);
    }
  }
  const files = await projectFiles(zed, root, path => !inputs.has(path), running, reserved, prefer);
  return [...inputs, ...files];
}

async function saveCargoArtifacts(zed, root, { workspace, files, named = [] }, running, saved) {
  const safePath = path => isProjectRelativePath(path) && !/[\\\x00-\x1f]/.test(path)
    && !path.split('/').includes('.git');
  if (workspace !== '' && !safePath(workspace)) throw new Error('Invalid Cargo workspace.');
  const workspacePath = workspace ? root + '/' + workspace : root;
  const directory = workspacePath + '/target';
  for (const [name, bytes] of files) {
    if (!safePath(name) || !name.startsWith('wasm32-wasip1/') || !(bytes instanceof Uint8Array)) {
      throw new Error('Invalid Cargo build artifact.');
    }
  }

  for (const [path, bytes, original] of named) {
    if (!safePath(path) || !(bytes instanceof Uint8Array) || (original !== undefined && !(original instanceof Uint8Array))) {
      throw new Error('Invalid named compiler output.');
    }
  }
  const folders = globalThis.zedLocalFolders;
  const write = async () => {
    if (!running() || (!files.length && !named.length)) return;
    // A build may finish after the user has moved or removed the workspace.
    await readProjectFile(zed, workspacePath + '/Cargo.toml');
    if (named.length && running()) {
      await saveCargoOutputs(zed, root, named, workspacePath + '/Cargo.toml');
      for (const [path] of named) saved(root + '/' + path);
    }
    for (const [name, bytes] of files) {
      if (!running()) return;
      const path = directory + '/' + name;
      try {
        if (folders?.rootFor(root)) {
          await folders.fs('create_dir', { path: path.slice(0, path.lastIndexOf('/')) });
          await folders.writeContents(path, bytes);
        } else if (isLanguageProject(root)) {
          await zed.write_browser_file(path, bytes);
        } else {
          throw new Error('The project folder is no longer connected.');
        }
      } catch (error) {
        throw new Error(`Could not save ${path}: ${error?.message ?? error}`);
      }
      saved(path);
    }
  };
  if (globalThis.navigator?.locks) return navigator.locks.request('zed-cargo-build:' + directory, write);
  await write();
}

/** Binary terminal transport backed by a sandboxed WASI worker. */
class BrowserTaskProcess {
  constructor(worker, label, { onArtifact, onBuild, retainWorker, onLockfile, onManifest, onCargoArtifacts, exitLabel, terminalPython }) {
    this.worker = worker;
    this.stdin = createStdin();
    this.decoder = new TextDecoder();
    this.output = [];
    this.line = '';
    this.exitCode = null;
    this.retainWorker = retainWorker;
    this.workerEvents = new AbortController();
    const listenerOptions = { signal: this.workerEvents.signal };
    // A shell-launched interpreter can stay at its prompt until Ctrl-D or Ctrl-C.
    if (!terminalPython) this.timer = setTimeout(() => this.fail(`${label} exceeded the five-minute task limit.`), 300000);
    worker.addEventListener('message', ({ data }) => {
      if (this.exitCode !== null) return;
      if (data.chunk instanceof Uint8Array) this.append(data.chunk);
      else if (data.cargoManifests && onManifest) {
        this.savingProjectFiles = onManifest(data.cargoManifests, data.lockfile).catch(error => this.fail(error.message));
      }
      else if (data.cargoLockfile && onLockfile) {
        this.savingProjectFiles = onLockfile(data.cargoLockfile).catch(error => {
          this.append(encoder.encode(`\r\nCould not save Cargo.lock: ${error.message ?? error}\r\n`));
        });
      }
      else if (data.buildOutput || data.cargoDiagnostics) onBuild?.(data);
      else if (data.artifact instanceof Uint8Array) {
        try { onArtifact(data.artifact); }
        catch (error) { this.fail(error.message); }
      }
      else if (typeof data.code === 'number') {
        const finish = () => this.finish(data.code, data.ranProgram ? 'Exit code' : exitLabel, true);
        if (data.cargoArtifacts && onCargoArtifacts && data.code === 0) {
          this.savingProjectFiles = Promise.resolve(this.savingProjectFiles)
            .then(() => onCargoArtifacts(data.cargoArtifacts))
            .catch(error => this.fail(error.message));
        }
        if (this.savingProjectFiles) this.savingProjectFiles.then(finish);
        else finish();
      }
      else if (typeof data.error === 'string') this.fail(data.error);
    }, listenerOptions);
    worker.addEventListener('error', event => {
      event.preventDefault();
      this.fail(event.message || `${label} worker stopped.`);
    }, listenerOptions);
    worker.addEventListener('messageerror', () => this.fail(`${label} returned an invalid message.`), listenerOptions);
  }

  fail(message) {
    if (this.exitCode !== null) return;
    this.append(encoder.encode(`\r\n${message}\r\n`));
    this.finish(1);
  }

  finish(code, statusLabel = 'Task exit code', reusable = false) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.append(encoder.encode(`\r\n${statusLabel}: ${code}\r\n`));
    clearTimeout(this.timer);
    this.stdin.close();
    this.workerEvents.abort();
    if (reusable && this.retainWorker) this.retainWorker(this.worker);
    else this.worker.terminate();
    this.onOutput?.();
  }

  write(bytes) {
    if (this.exitCode !== null) return;
    const input = this.decoder.decode(bytes, { stream: true }).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
    let echo = '';
    for (const key of input) {
      if (key === '\x03') {
        this.append(encoder.encode(echo + '^C\r\n'));
        this.finish(130);
        return;
      }
      if (key === '\x04') {
        if (this.line) this.stdin.write(encoder.encode(this.line));
        this.stdin.close();
        break;
      }
      if (key === '\r' || key === '\n') {
        if (key === '\n' && this.previousKey === '\r') continue;
        if (!this.stdin.write(encoder.encode(this.line + '\n'))) break;
        this.line = '';
        echo += '\r\n';
      } else if (key === '\x7f' || key === '\b') {
        if (this.line) {
          this.line = Array.from(this.line).slice(0, -1).join('');
          echo += '\b \b';
        }
      } else if ((key >= ' ' || key === '\t') && this.line.length < INPUT_LIMIT) {
        this.line += key;
        echo += key;
      }
      this.previousKey = key;
    }
    if (echo) this.append(encoder.encode(echo));
  }

  append(bytes) {
    this.output.push(bytes);
    this.onOutput?.();
  }

  async read() {
    if (!this.output.length && this.exitCode === null) {
      await new Promise(resolve => { this.onOutput = resolve; });
      this.onOutput = undefined;
    }
    const data = joinBytes(this.output);
    this.output.length = 0;
    return { data, ended: this.exitCode !== null, exitCode: this.exitCode, signal: null };
  }
}

export class BrowserRunBridge {
  constructor(zed, makeWorker = path => new Worker(path, { type: 'module' }), onRustBuild) {
    this.zed = zed;
    this.makeWorker = makeWorker;
    this.onRustBuild = onRustBuild;
    this.sessions = new Map();
    this.pendingRustChecks = new Map();
  }

  accepts(options) { return PROGRAMS.has(options.command); }
  owns(id) { return id.startsWith(SESSION_PREFIX); }

  async openProjectProgram(command, { root, cwd, script, scriptArgument, programArgs, pythonArgv, environment }) {
    const program = PROGRAMS.get(command);
    if (!isLanguageProject(root) || (cwd !== root && !projectPath(cwd, root))) {
      throw new Error('Choose a directory inside the open browser project.');
    }
    const pythonCommand = command === 'browser-python' && Array.isArray(pythonArgv);
    let source;
    if (script !== undefined || !pythonCommand) {
      if (!projectPath(script, root)) throw new Error(`Choose a ${program.label} file inside the open browser project.`);
      const folders = globalThis.zedLocalFolders;
      const bytes = command === 'browser-wasi' && folders?.rootFor(script)
        ? folders.openFile(script).then(file => file.arrayBuffer()).then(buffer => new Uint8Array(buffer))
        : readProjectFile(this.zed, script);
      source = await bytes.catch(() => undefined);
      if (!source && !pythonCommand) throw new Error(`${program.label} could not open ${scriptArgument}.`);
    }
    // CPython reports missing operands with its own diagnostic and exit code.
    return this.start({
      root, cwd, script: source ? script : undefined, scriptArgument, source, command,
      target: program.targets[0], programArgs, pythonArgv, environment,
    });
  }

  async openCargo({ root, cwd, script, action, programArgs, environment }) {
    const targets = { build: 'cargo-build', rustc: 'cargo-rustc', check: 'cargo-check', tree: 'cargo-tree', info: 'cargo-info', metadata: 'cargo-metadata', fetch: 'cargo-fetch', update: 'cargo-update',
      'locate-project': 'cargo-locate-project', pkgid: 'cargo-pkgid',
      'generate-lockfile': 'cargo-generate-lockfile', run: 'cargo-run', test: 'cargo-test', bench: 'cargo-bench', clippy: 'clippy', add: 'cargo-add', remove: 'cargo-remove' };
    const source = script === undefined ? undefined : await readProjectFile(this.zed, script);
    return this.start({
      root, cwd: root, script, source, command: 'browser-rust', target: targets[action],
      programArgs, cargoDirectory: cwd, environment,
    });
  }

  takeClangWorker(path) {
    const idleWorker = this.idleClangWorker;
    if (!idleWorker) return this.makeWorker(path);
    clearTimeout(idleWorker.timer);
    this.idleClangWorker = undefined;
    return idleWorker.worker;
  }

  retainClangWorker(worker) {
    const timer = setTimeout(() => {
      this.idleClangWorker = undefined;
      worker.terminate();
    }, CLANG_IDLE_MS);
    timer.unref?.();
    this.idleClangWorker = { worker, timer };
  }

  async open({ cwd, command, args, env }) {
    const program = PROGRAMS.get(command);
    const bufferText = env?.ZED_BROWSER_SOURCE;
    const script = args?.[0];
    const target = args?.[1] ?? (command === 'browser-python' ? 'python' : undefined);
    if (!program?.targets.includes(target)) throw new Error('Unsupported browser build target.');
    const acceptsArgs = command === 'browser-wasi' || target === 'wasi' || target === 'python' || target === 'cargo-test' || target === 'cargo-bench';
    let programArgs;
    if (args?.length > 2) {
      if (!acceptsArgs || args[2] !== '--') throw new Error('Invalid browser task arguments.');
      programArgs = args.slice(3);
    }
    if (command === 'browser-wasi') {
      return this.openProjectProgram(command, { root: cwd, cwd, script, scriptArgument: script, programArgs });
    }
    let source;
    if (typeof bufferText === 'string') source = encoder.encode(bufferText);
    else if ((target === 'cargo-test' || target === 'cargo-bench') && isLanguageProject(cwd) && projectPath(script, cwd)) {
      source = await readProjectFile(this.zed, script);
    }
    return this.start({
      root: cwd, cwd, script, source,
      command, target, programArgs,
    });
  }

  async start({ root, cwd, script, scriptArgument, source, command, target, programArgs, cargoDirectory, pythonArgv, environment }) {
    if ((pythonArgv ?? programArgs)?.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new Error('Program arguments must be strings without NUL characters.');
    }
    if (!globalThis.crossOriginIsolated) throw new Error('Open the top-level Zed page to run browser tasks.');
    const executeWasi = command === 'browser-wasi';
    const compiling = !executeWasi && command !== 'browser-python';
    const withoutFile = script === undefined && ((command === 'browser-python' && Array.isArray(pythonArgv))
      || (command === 'browser-rust' && target === 'cargo-info'));
    if (!isLanguageProject(root) || (!withoutFile && (!projectPath(script, root) || !source))
      || (!executeWasi && source?.byteLength > MAX_FILE)) throw new Error('The file is outside the browser project or too large.');
    const program = PROGRAMS.get(command);
    if (compiling && this.backgroundClippy) {
      const { id, ...check } = this.backgroundClippy;
      const { root } = check;
      if (!(target === 'clippy' && cwd === root) && !this.pendingRustChecks.has(root)) {
        this.pendingRustChecks.set(root, check);
      }
      await this.close(id);
    }
    if (this.sessions.size >= 3 || (compiling && this.compiling)) {
      throw new Error('Finish the running browser build or close a browser task terminal first.');
    }
    const id = SESSION_PREFIX + crypto.randomUUID();
    const onBuild = command === 'browser-rust' ? snapshot => this.onRustBuild?.(cwd, snapshot) : undefined;
    const reusableClang = command === 'browser-cc';
    const worker = reusableClang ? this.takeClangWorker(program.worker) : this.makeWorker(program.worker);
    const retainWorker = reusableClang ? worker => this.retainClangWorker(worker) : undefined;
    const saveLock = command === 'browser-rust' ? lock => saveCargoLockfile(this.zed, root, lock) : undefined;
    const saveManifest = (target === 'cargo-add' || target === 'cargo-remove') && ((manifests, lock) =>
      saveCargoDependencyEdit(this.zed, root, manifests, lock));
    const exitLabel = {
      'cargo-test': 'Test exit code', 'cargo-bench': 'Bench exit code', 'cargo-check': 'Check exit code', 'cargo-tree': 'Cargo exit code', 'cargo-metadata': 'Cargo exit code',
      'cargo-info': 'Cargo exit code', 'cargo-locate-project': 'Cargo exit code', 'cargo-pkgid': 'Cargo exit code',
      'cargo-generate-lockfile': 'Cargo exit code', 'cargo-fetch': 'Cargo exit code', 'cargo-update': 'Cargo exit code', 'cargo-add': 'Cargo exit code', 'cargo-remove': 'Cargo exit code',
    }[target] ?? 'Build exit code';
    const onArtifact = data => {
      if (target !== 'linux-x86_64' && target !== 'linux-x86_64-static') {
        throw new Error('Unexpected browser build artifact.');
      }
      const stem = script.split('/').pop().replace(/\.[^.]+$/, '').replace(/[^\w.-]/g, '_');
      const link = document.createElement('a');
      const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
      link.href = url;
      link.download = `${stem || 'program'}-${target}.elf`;
      link.hidden = true;
      document.body.append(link);
      try { link.click(); }
      finally { link.remove(); }
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      process.append(encoder.encode(`Built ${link.download}\r\n`));
    };
    const artifactSaved = path => {
      const directory = (cargoDirectory ?? cwd) + '/';
      const display = path.startsWith(directory) ? path.slice(directory.length) : path;
      process.append(encoder.encode(`Built ${display}\r\n`));
    };
    const process = new BrowserTaskProcess(worker, program.label, {
      onArtifact, onBuild, retainWorker, onLockfile: saveLock, onManifest: saveManifest, exitLabel,
      terminalPython: command === 'browser-python' && Array.isArray(pythonArgv),
      onCargoArtifacts: (target === 'cargo-build' || target === 'cargo-rustc') && (artifacts => saveCargoArtifacts(this.zed, root, artifacts,
        () => process.exitCode === null, artifactSaved)),
    });
    if (compiling) this.compiling = id;
    this.sessions.set(id, process);
    process.append(encoder.encode(`Starting ${program.label}…\r\n`));
    const running = () => process.exitCode === null;
    const startJob = async () => {
      if (reusableClang) worker.postMessage({ type: 'prepare-clang', target });
      const files = executeWasi
        ? await projectFiles(this.zed, root, path => path !== script, running)
        : await readProject(this.zed, { cwd: root, script, source, command, target }, running);
      if (running()) process.worker.postMessage({
        cwd, script, scriptArgument, files, command, target, programArgs, pythonArgv, environment, cargoDirectory, stdin: process.stdin.buffer,
        reusableClang, root, binary: executeWasi ? source : undefined,
      }, executeWasi ? [source.buffer] : []);
    };
    startJob().catch(error => process.fail(error.message));
    return id;
  }

  scheduleRustCheck(root, path, args) {
    if (typeof path !== 'string' || !path.endsWith('.rs') || !projectPath(path, root)) return;
    this.pendingRustChecks.set(root, { root, path, args });
    this.queueRustCheck();
  }

  queueRustCheck() {
    clearTimeout(this.clippyTimer);
    this.clippyTimer = setTimeout(() => {
      this.clippyTimer = undefined;
      this.runScheduledRustCheck().catch(error => console.warn('Clippy check failed.', error.message));
    }, 650);
  }

  async runScheduledRustCheck() {
    const pending = this.pendingRustChecks.values().next().value;
    if (!pending || this.compiling || this.sessions.size >= 3) return;
    const { root, path } = pending;
    const bytes = await readProjectFile(this.zed, path).catch(() => undefined);
    if (this.pendingRustChecks.get(root) !== pending || this.compiling || this.sessions.size >= 3) return;
    this.pendingRustChecks.delete(root);
    if (!bytes || bytes.length > MAX_FILE) {
      if (this.pendingRustChecks.size) this.queueRustCheck();
      return;
    }
    const id = await this.start({
      root, cwd: root, command: 'browser-rust', target: 'clippy',
      script: path, source: bytes, programArgs: pending.args,
    });
    this.backgroundClippy = { id, ...pending };
    try {
      while (!(await this.read(id)).ended) { /* Drain output without opening a task terminal. */ }
    } finally {
      if (this.backgroundClippy?.id === id) this.backgroundClippy = undefined;
    }
  }

  releaseCompiler(id) {
    if (this.compiling === id) this.compiling = undefined;
    if (!this.compiling && this.pendingRustChecks.size && !this.clippyTimer) this.queueRustCheck();
  }

  async read(id) {
    const process = this.sessions.get(id);
    if (!process) return { data: new Uint8Array(), ended: true };
    const result = await process.read();
    if (result.ended) {
      this.sessions.delete(id);
      this.releaseCompiler(id);
    }
    return result;
  }

  async write(id, data) { this.sessions.get(id)?.write(data); }
  async close(id) {
    this.sessions.get(id)?.finish(130);
    this.sessions.delete(id);
    this.releaseCompiler(id);
  }
}
