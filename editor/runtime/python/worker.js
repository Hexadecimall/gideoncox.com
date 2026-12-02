import { WASI, PreopenDirectory, ConsoleStdout } from '../rust/wasi/index.js';
import { TerminalOutput, TerminalStdin, writeFile } from '../terminal-wasi.js?v=python-cli-1';
import { loadVersionedBytes, loadVersionedModule } from '../compiler/assets.js?v=python-cli-1';

async function run({ cwd, script, scriptArgument = script, files, stdin, programArgs = [], pythonArgv, environment }, output) {
  const [module, stdlib] = await Promise.all([
    loadVersionedModule(new URL('./python.wasm.gz?v=3.14.10-cli-1', import.meta.url)),
    loadVersionedBytes(new URL('./python314.zip.gz?v=3.14.10', import.meta.url)),
  ]);
  const root = new PreopenDirectory('/', new Map());
  writeFile(root.dir, '/usr/lib/python314.zip', stdlib, true);
  for (const [path, data] of files) writeFile(root.dir, path, data);
  let directory = root.dir;
  for (const part of cwd.slice(1).split('/')) {
    directory = directory.contents.get(part) || directory.create_entry_for_path(part, true).entry;
  }

  const tty = new ConsoleStdout(bytes => output.write(bytes));
  const args = pythonArgv ?? ['python3', scriptArgument, ...programArgs];
  const variables = { PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHON_BASIC_REPL: '1',
    ...environment, PWD: cwd };
  const wasi = new WASI(args, Object.entries(variables).map(([name, value]) => name + '=' + value), [
    new TerminalStdin(stdin, output), tty, tty, root,
  ], { debug: false });
  const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi.wasiImport });
  return wasi.start(instance);
}

self.addEventListener('message', async ({ data }) => {
  const output = new TerminalOutput();
  try {
    const code = await run(data, output);
    output.flush();
    postMessage({ code, ranProgram: true });
  } catch (error) {
    output.flush();
    postMessage({ error: error.message });
  } finally {
    self.close();
  }
}, { once: true });
