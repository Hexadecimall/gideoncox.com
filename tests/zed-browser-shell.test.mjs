import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Shell } from '../assets/js/terminal/shell.js';
import { selectCargoManifest } from '../editor/runtime/compiler/cargo-dependencies.js';
import { BrowserRunBridge } from '../assets/js/zed/browser-run.js';
import { BrowserShellBridge } from '../assets/js/zed/browser-shell.js';
import { BrowserTerminalProject } from '../assets/js/zed/terminal-project.js';
import { terminalTransport } from '../assets/js/zed/native-terminal.js';
import { WorkerHost } from './fixtures/zed-worker-host.mjs';

const encode = new TextEncoder();
const decode = new TextDecoder();

test('terminal routing keeps the browser shell, WASI tasks, and Ark PTY distinct', async t => {
  globalThis.zedLocalFolders = {
    rootFor: path => path?.startsWith('/browser-folders/folder') ? '/browser-folders/folder' : undefined,
  };
  t.after(() => { delete globalThis.zedLocalFolders; });
  const browser = {
    accepts: ({ command }) => command === 'browser-cc', owns: id => id === 'task',
    open: async () => 'task', read: async () => 'WASI task',
  };
  const shell = new BrowserShellBridge();
  t.mock.method(shell, 'open', async () => 'browser-shell:1');
  t.mock.method(shell, 'read', async () => 'Browser Ark');
  const host = { open: async options => options, read: async () => 'native Ark' };
  const transport = terminalTransport(host, browser, shell);
  assert.equal(await transport.open({ command: null, cwd: null }), 'browser-shell:1');
  assert.equal(await transport.open({ cwd: '/home/web/project' }), 'browser-shell:1');
  assert.equal(await transport.open({ cwd: '/browser-folders/folder/src' }), 'browser-shell:1');
  assert.equal(await transport.open({ command: 'browser-ark', cwd: '/native/repo' }), 'browser-shell:1');
  assert.equal(await transport.open({ command: 'browser-cc', cwd: '/home/web' }), 'task');
  assert.deepEqual(await transport.open({ command: 'ark-connector', cwd: '/browser-folders/folder' }), {
    command: null, cwd: null, args: [],
  });
  assert.deepEqual(await transport.open({ cwd: '/native/repo' }), { cwd: '/native/repo' });
  assert.equal(await transport.read('browser-shell:1'), 'Browser Ark');
  assert.equal(await transport.read('task'), 'WASI task');
  assert.equal(await transport.read('host'), 'native Ark');
});

test('Cargo resolves an explicit manifest without consuming program or test arguments', () => {
  const root = '/home/web', cwd = root + '/tasks';
  const select = (action, ...args) => selectCargoManifest(action, args, root, cwd);
  const path = '../rust project/Cargo.toml';
  const script = root + '/rust project/Cargo.toml';
  const appArgs = ['--manifest-path', 'app argument'];
  assert.deepEqual(select('run', '--bin', 'demo', '-m', path, '--', ...appArgs), {
    script, programArgs: ['--bin', 'demo', '--', ...appArgs],
  });
  assert.deepEqual(select('run', '-vp', 'example', '--manifest-path=' + path, 'start', ...appArgs), {
    script, programArgs: ['-vp', 'example', 'start', ...appArgs],
  });
  assert.deepEqual(select('run', 'start', ...appArgs), { script: undefined, programArgs: ['start', ...appArgs] });
  assert.deepEqual(select('test', 'my_test', '-m' + path, '--', ...appArgs), {
    script, programArgs: ['my_test', '--', ...appArgs],
  });
  assert.deepEqual(select('add', '--path', '../lib', '--manifest-path', path), {
    script, programArgs: ['--path', '../lib'],
  });
  assert.throws(() => select('check', '--manifest-path'), /Expected a path/);
  assert.throws(() => select('build', '-m', path, '--manifest-path=' + path), /once/);
  assert.throws(() => select('add', '-m', '../../Cargo.toml'), /outside/);
});

test('Browser Ark runs the WASM shell with line editing, quoted text, pipes, and exit status', async t => {
  const modules = await Promise.all(['ark-core', 'terminal'].map(async name =>
    WebAssembly.compile(await readFile(new URL(`../assets/wasm/${name}.wasm`, import.meta.url)))));
  const runtime = new Shell(...modules);
  for (const command of ['"./a b.wasm"', "'./a b.wasm'", './a\\ b.wasm']) {
    const run = runtime.evaluate(command + ' "two words" ""', undefined, true);
    assert.deepEqual(run.next().value.wasi, {
      script: '/home/web/a b.wasm', scriptArgument: './a b.wasm', programArgs: ['two words', ''],
    });
    assert.equal(run.next(7).value.code, 7);
  }
  const worker = new EventTarget();
  worker.terminate = () => {};
  const commands = [];
  worker.postMessage = ({ id, type, source, interrupt }) => {
    let value = { cwd: '/home/web' };
    if (type === 'run') {
      commands.push(source);
      value = runtime.run(source, interrupt && new Int32Array(interrupt));
    }
    worker.dispatchEvent(new MessageEvent('message', { data: { id, value } }));
  };
  const shell = new BrowserShellBridge(() => worker);
  const id = await shell.open({ columns: 80 });
  t.after(() => shell.close(id));
  assert.match(decode.decode((await shell.read(id)).data), /ark:~ \$ /);

  shell.write(id, encode.encode('\x1b[200~printf "%s\\n" "two words" | grep two > result.txt\ncat result.txt\x1b[201~'));
  await shell.read(id);
  assert.deepEqual(commands, []);
  shell.write(id, encode.encode('\r\n'));
  let result = '';
  while (!result.includes('\r\ntwo words\r\n')) {
    result += decode.decode((await shell.read(id)).data);
  }
  assert.equal(commands.length, 1);
  assert.equal(runtime.files.request('read', 'result.txt')[0], 'two words\n');

  shell.write(id, encode.encode('exit 1\x7f7\r'));
  let exit;
  do { exit = await shell.read(id); } while (!exit.ended);
  assert.equal(commands.at(-1), 'exit 7');
  assert.equal(exit.exitCode, 7);
  assert.equal(shell.sessions.size, 0);
});

test('the Ark worker reads and updates the live Zed project, expands globs, and opens a file', { timeout: 8000 }, async t => {
  const cwd = '/home/web/project';
  const path = `${cwd}/notes.txt`;
  const files = new Map([[cwd, null], [path, 'editor text\n']]);
  const opened = [];
  const project = new BrowserTerminalProject({
    async terminal_project_fs(root, operation, json) {
      assert.equal(root, '/home/web');
      const [path, value] = JSON.parse(json);
      let result = [];
      switch (operation) {
        case 'metadata':
          if (files.has(path)) result = files.get(path) === null ? ['d', '0'] : ['f', String(files.get(path).length)];
          break;
        case 'list':
          for (const [child, content] of files) {
            if (child.startsWith(path + '/') && !child.slice(path.length + 1).includes('/')) {
              result.push(child, content === null ? 'd' : 'f');
            }
          }
          break;
        case 'read': result = [files.get(path)]; break;
        case 'write': files.set(path, value); break;
        case 'append': files.set(path, (files.get(path) ?? '') + value); break;
        default: assert.fail(`Unexpected operation ${operation}`);
      }
      return JSON.stringify(result);
    },
    async open_file(path) { opened.push(path); },
  });
  const worker = new URL('./fixtures/zed-terminal-project-worker.mjs', import.meta.url);
  const shell = new BrowserShellBridge(() => new WorkerHost(worker), project);
  const id = await shell.open({ cwd, columns: 80 });
  t.after(() => shell.close(id));

  async function run(command, expected) {
    shell.write(id, encode.encode(`${command}\recho done\r`));
    let output = '';
    while (!output.includes('\r\ndone\r\n')) output += decode.decode((await shell.read(id)).data);
    assert.match(output, expected);
  }

  await run('cat *.txt', /\r\neditor text\r\n/);
  await run('echo shell text >> notes.txt', /done/);
  assert.equal(files.get(path), 'editor text\nshell text\n');
  await run('edit notes.txt', /done/);
  assert.deepEqual(opened, [path]);
  await run('echo outside > ../../outside.txt', /path is outside the open project/);
  assert.equal(files.size, 2);
  const browserRoot = '/home/web';
  await assert.rejects(project.fs(browserRoot, 'read', [`${browserRoot}-outside/notes.txt`]), /outside/);
});

test('Browser Ark runs CPython scripts, modules, commands and the interactive prompt', { timeout: 12000 }, async t => {
  const isolation = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
  Object.defineProperty(globalThis, 'crossOriginIsolated', { configurable: true, value: true });
  t.after(() => {
    if (isolation) Object.defineProperty(globalThis, 'crossOriginIsolated', isolation);
    else delete globalThis.crossOriginIsolated;
  });
  const root = '/home/web';
  const cwd = `${root}/project/run`;
  const script = `${root}/project/argument demo.py`;
  const helper = `${root}/project/helper.py`;
  const packageRoot = `${cwd}/sample`;
  const moduleMain = packageRoot + '/__main__.py';
  const moduleHelper = packageRoot + '/helper.py';
  const files = new Map([
    [script, 'import json, os, sys, helper\nprint(json.dumps([sys.argv, os.getcwd(), helper.text, input()]))\nsys.exit(23)'],
    [helper, 'text = "helper"'],
    [moduleMain, 'import json, os, sys\nfrom .helper import value\nprint(json.dumps([__package__, value, os.getcwd(), sys.argv, sys.orig_argv]))\nsys.exit(9)'],
    [moduleHelper, 'value = 42'],
  ]);
  const editor = {
    async terminal_project_fs(_root, operation, args) {
      const [path] = JSON.parse(args);
      if (operation === 'list') {
        if (path === root) return JSON.stringify([root + '/project', 'd']);
        if (path === root + '/project') return JSON.stringify([cwd, 'd', script, 'f', helper, 'f']);
        if (path === cwd) return JSON.stringify([packageRoot, 'd']);
        assert.equal(path, packageRoot);
        return JSON.stringify([moduleMain, 'f', moduleHelper, 'f']);
      }
      assert.equal(operation, 'metadata');
      if (files.has(path)) return JSON.stringify(['f', String(encode.encode(files.get(path)).length)]);
      assert.ok(cwd.startsWith(path));
      return '["d","0"]';
    },
    async read_browser_file(path) {
      assert.ok(files.has(path), path);
      return encode.encode(files.get(path));
    },
  };
  const fixture = new URL('./fixtures/zed-terminal-project-worker.mjs', import.meta.url);
  const pythonWorker = new URL('?runtime=python', fixture);
  const browser = new BrowserRunBridge(editor, () => new WorkerHost(pythonWorker));
  const shell = new BrowserShellBridge(() => new WorkerHost(fixture), new BrowserTerminalProject(editor), browser);
  const id = await shell.open({ cwd, columns: 80 });
  t.after(() => shell.close(id));

  async function readThrough(marker) {
    let output = '';
    while (!output.includes(marker)) output += decode.decode((await shell.read(id)).data);
    return output;
  }

  shell.write(id, encode.encode('python3 "../argument demo.py" --mode "two words" "" 雪\r'));
  await readThrough('Starting Python');
  shell.write(id, encode.encode('from stdin\r'));
  const output = await readThrough('\x1b[32mark:~/project/run $ ');
  assert.match(output, /Exit code: 23/);
  const line = output.split('\r\n').find(line => line.startsWith('[['));
  assert.deepEqual(JSON.parse(line), [
    ['../argument demo.py', '--mode', 'two words', '', '雪'], cwd, 'helper', 'from stdin',
  ]);
  shell.write(id, encode.encode('echo $?\r'));
  await readThrough('\r\n23\r\n');

  async function python(command, exitCode) {
    shell.write(id, encode.encode(command + '\r'));
    const output = await readThrough('Exit code: ' + exitCode + '\r\n');
    assert.ok(output.includes('Exit code: ' + exitCode), output);
    return output;
  }
  const moduleOutput = await python('python3 -m sample "two words" "" 雪', 9);
  assert.deepEqual(JSON.parse(moduleOutput.split('\r\n').find(line => line.startsWith('["sample"'))), [
    'sample', 42, cwd, [moduleMain, 'two words', '', '雪'], ['python3', '-m', 'sample', 'two words', '', '雪'],
  ]);
  const inline = await python(`python -O -c 'import sys; print((__debug__, sys.stdin.isatty(), sys.argv, sys.orig_argv[0]))' --flag`, 0);
  assert.match(inline, /\(False, True, \['-c', '--flag'\], 'python'\)/);
  const isolated = await python(`python3 -I -c 'import json, sys; print(json.dumps(sys.flags.isolated))'`, 0);
  assert.match(isolated, /\r\n1\r\n/);
  assert.doesNotMatch(isolated, /Could not find platform/);
  assert.match(await python('python3 missing.py', 2), /can't open file/);
  assert.match(await python('python3 --version', 0), /Python 3\.14\.10/);
  assert.match(await python('python3 -m module_does_not_exist', 1), /No module named module_does_not_exist/);
  assert.match(await python('python3 -c', 2), /Argument expected for the -c option/);

  shell.write(id, encode.encode('python3\r'));
  await readThrough('>>> ');
  shell.write(id, encode.encode('count = 40\r'));
  await readThrough('>>> ');
  shell.write(id, encode.encode('count + 2\r'));
  assert.match(await readThrough('>>> '), /\r\n42\r\n/);
  shell.write(id, Uint8Array.of(4));
  assert.match(await readThrough('\x1b[32mark:~/project/run $ '), /Exit code: 0/);
  async function runProjectTask(source) {
    const id = await shell.open({ cwd, command: 'browser-ark-task', args: ['-i', '-c', source],
      env: { SAMPLE: 'task value' }, columns: 80 });
    let output = '';
    for (;;) {
      const result = await shell.read(id);
      output += decode.decode(result.data);
      if (result.ended) return { output, code: result.exitCode };
    }
  }
  const builtin = await runProjectTask('echo "$SAMPLE"; pwd; exit 17');
  assert.deepEqual(builtin, { output: 'task value\r\n' + cwd + '\r\n', code: 17 });
  const delegated = await runProjectTask(`python3 -c 'import os, sys; print(os.environ["SAMPLE"]); sys.exit(7)'`);
  assert.match(delegated.output, /task value/);
  assert.equal(delegated.code, 7);
  assert.equal((await runProjectTask('echo "unfinished')).code, 2);
  assert.deepEqual(await runProjectTask('printf a; printf b'), { output: 'ab\r\n', code: 0 });
  const chain = await runProjectTask([
    'runner() { TEMP=two python3 -c \'import os, sys; print(os.environ["TEMP"]); sys.exit(6)\'; }',
    'echo begin',
    'runner && echo skipped || echo "child status $?"',
    'for arg in a b; do python3 -c \'import sys; print(sys.argv[1])\' "$arg"; done',
    'echo "$TEMP:end"',
  ].join('; '));
  assert.equal(chain.code, 0, chain.output);
  assert.doesNotMatch(chain.output, /skipped/);
  assert.match(chain.output, /begin[\s\S]*two\r\n[\s\S]*child status 6[\s\S]*\r\na\r\n[\s\S]*\r\nb\r\n[\s\S]*:end/);
  const failure = await runProjectTask("true && python3 -c 'raise SystemExit(19)' && echo skipped");
  assert.equal(failure.code, 19, failure.output);
  assert.doesNotMatch(failure.output, /skipped/);
  const interrupted = await shell.open({ cwd, command: 'browser-ark-task',
    args: ['-i', '-c', "python3 -c 'print(12345, flush=True); input()'; echo should-not-run"], columns: 80 });
  let transcript = '';
  while (!transcript.includes('12345')) transcript += decode.decode((await shell.read(interrupted)).data);
  shell.write(interrupted, Uint8Array.of(3));
  for (;;) {
    const part = await shell.read(interrupted);
    transcript += decode.decode(part.data);
    if (part.ended) {
      assert.equal(part.exitCode, 130, transcript);
      break;
    }
  }
  assert.doesNotMatch(transcript, /should-not-run/);
  assert.equal(browser.sessions.size, 0);
});
