import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { BrowserPython } from '../assets/js/zed/browser-python.js';
import { applyDocumentChanges, documentReplacement, LspFrames, lspFrame } from '../assets/js/zed/lsp-stream.js';
import { WorkerHost } from './fixtures/zed-worker-host.mjs';
import { initSync, formatProjectFile, formatProjectRange } from '../assets/vendor/ruff/0.17.6-range-1/ruff_wasm.js';

test('LSP frames preserve split Unicode bytes and multiple messages', () => {
  const first = { jsonrpc: '2.0', method: 'text', params: 'π 🐍' };
  const next = { jsonrpc: '2.0', id: 2, result: null };
  const a = lspFrame(first);
  const b = lspFrame(next);
  const tail = Uint8Array.from([...a.slice(-3), ...b]);
  const reader = new LspFrames();
  assert.deepEqual(reader.push(a.slice(0, 7)), []);
  assert.deepEqual(reader.push(a.slice(7, -3)), []);
  assert.deepEqual(reader.push(tail), [first, next]);
});

test('Pyright queues WebKit startup, retries one opaque failure, and releases the next server', async t => {
  t.mock.method(globalThis.navigator, 'userAgent', () => 'AppleWebKit/605.1 Mobile', { getter: true });
  Object.defineProperty(globalThis.navigator, 'serviceWorker', { configurable: true, value: { controller: {} } });
  t.after(() => { delete globalThis.navigator.serviceWorker; });
  const workers = [];
  const writes = [];
  const python = new BrowserPython({ list_browser_paths: async () => '[]' }, () => {
    const worker = new EventTarget();
    worker.postMessage = message => writes.push([worker, message]);
    worker.terminate = () => { worker.stopped = true; };
    workers.push(worker);
    return worker;
  }, async () => ({}));
  t.after(() => python.close());
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const open = async name => (await python.processOpen({ command: 'zed-browser-pyright', cwd: '/home/web/' + name })).id;
  const first = await open('first');
  const cancelled = await open('cancelled');
  const last = await open('last');
  await python.processClose(cancelled);
  const init = lspFrame({ jsonrpc: '2.0', id: 17, method: 'initialize', params: { rootUri: 'file:///home/web/first' } });
  const pending = python.processWrite(first, init);
  const ready = worker => worker.dispatchEvent(new MessageEvent('message', { data: { type: 'pyright/ready' } }));
  const fail = worker => worker.dispatchEvent(new Event('error', { cancelable: true }));

  assert.equal(workers.length, 1);
  fail(workers[0]);
  assert.equal(workers.length, 2);
  assert.equal(workers[0].stopped, true);
  ready(workers[0]);
  await tick();
  assert.equal(writes.some(([, m]) => m.id === 17), false);
  ready(workers[1]);
  await pending;
  await tick();
  assert.deepEqual(writes.filter(([, m]) => m.id === 17).map(([worker]) => worker), [workers[1]]);
  assert.equal(workers.length, 3);
  fail(workers[2]);
  fail(workers[3]);
  const failed = await python.processRead(last);
  assert.equal(failed.exitCode, 1);
  assert.match(new TextDecoder().decode(failed.stderr), /Pyright could not load its worker/);
  fail(workers[1]); // A failure after initialization cannot replay the document stream.
  assert.equal((await python.processRead(first)).ended, true);
  assert.equal(workers.length, 4);
});

test('browser Pyright resolves project imports and returns core LSP results', { timeout: 20_000 }, async context => {
  const encode = new TextEncoder();
  const root = '/home/web/sample';
  const source = root + '/main.py';
  const uri = 'file://' + source;
  const helper = root + '/helpers.py';
  const contents = new Map([
    [source, 'from helpers import calculate\nresult = calculate(3)\nwrong: str = result\n'],
    [helper, 'def calculate(n: int) -> int:\n    return n + 1\n'],
  ]);
  const fs = {
    terminal_project_fs: async (_, operation, args) => {
      const [path] = JSON.parse(args);
      if (operation === 'list') return JSON.stringify([...contents.keys()].flatMap(file => [file, 'f']));
      assert.equal(operation, 'metadata');
      return JSON.stringify(contents.has(path) ? ['f', encode.encode(contents.get(path)).length] : []);
    },
    read_browser_file: async path => encode.encode(contents.get(path)),
  };
  const vendor = new URL('../assets/vendor/pyright/', import.meta.url);
  const ruff = new URL('../assets/vendor/ruff/0.17.6-range-1/ruff_wasm_bg.wasm', import.meta.url);
  const diskWrites = [];
  const makeWorker = () => {
    const worker = new WorkerHost(new URL('./fixtures/pyright-classic-worker.mjs', import.meta.url));
    const post = worker.postMessage.bind(worker);
    worker.postMessage = message => {
      if (message.method?.startsWith('pyright/')) diskWrites.push(message);
      post(message);
    };
    return worker;
  };
  const python = new BrowserPython(fs, makeWorker,
    async () => JSON.parse(await readFile(new URL('typeshed-stdlib.json', vendor), 'utf8')),
    async (text, project, path, range) => {
      initSync({ module: await readFile(ruff) });
      return range ? formatProjectRange(text, path, project, range) : formatProjectFile(text, path, project);
    });
  context.after(() => python.close());
  const command = 'zed-browser-pyright';
  await assert.rejects(python.processOpen({ command, cwd: '/outside' }), /browser files only/);
  const { id } = await python.processOpen({ command, cwd: root });
  const frames = new LspFrames();
  const inbox = [];
  const send = message => python.processWrite(id, lspFrame({ jsonrpc: '2.0', ...message }));
  const receive = async (match, description) => {
    let index;
    const deadline = AbortSignal.timeout(5000);
    const timeout = new Promise((_, reject) => {
      deadline.addEventListener('abort', () => reject(new Error(`Timed out waiting for ${description}`)), { once: true });
    });
    while ((index = inbox.findIndex(match)) < 0) {
      const result = await Promise.race([python.processRead(id), timeout]);
      assert.equal(result.ended, false, new TextDecoder().decode(result.stderr));
      for (const message of frames.push(result.stdout)) {
        if (typeof message.method === 'string' && message.id !== undefined) {
          if (message.method === 'workspace/configuration') {
            assert.ok(message.params.items.every(item => item.scopeUri === 'file://' + root));
          }
          if (message.method === 'client/registerCapability') {
            for (const registration of message.params.registrations) {
              if (registration.method !== 'workspace/didChangeWatchedFiles') continue;
              assert.ok(registration.registerOptions.watchers.some(watcher =>
                watcher.globPattern.baseUri === 'file://' + root && watcher.globPattern.pattern === '**'));
            }
          }
          const response = message.method === 'workspace/configuration'
            ? message.params.items.map(() => null) : null;
          await send({ id: message.id, result: response });
        } else inbox.push(message);
      }
    }
    return inbox.splice(index, 1)[0];
  };
  const reply = async id => {
    const message = await receive(item => item.id === id, `response ${id}`);
    assert.equal(message.error, undefined, JSON.stringify(message));
    return message.result;
  };
  try {
    await send({ id: 1, method: 'initialize', params: {
      processId: null, rootPath: root, rootUri: 'file://' + root,
      workspaceFolders: [{ uri: 'file://' + root, name: 'sample' }],
      capabilities: {
        workspace: {
          workspaceFolders: true,
          configuration: true,
          didChangeWatchedFiles: { dynamicRegistration: true, relativePatternSupport: true },
          workspaceEdit: { documentChanges: true },
        },
        window: { workDoneProgress: true },
      },
    } });
    const { capabilities } = await reply(1);
    assert.ok(capabilities.hoverProvider && capabilities.completionProvider && capabilities.definitionProvider);
    assert.equal(capabilities.documentFormattingProvider, true);
    assert.equal(capabilities.documentRangeFormattingProvider, true);
    await send({ method: 'initialized', params: {} });
    await send({ method: 'textDocument/didOpen', params: {
      textDocument: { uri, languageId: 'python', version: 1, text: contents.get(source) },
    } });
    const params = { textDocument: { uri }, position: { line: 1, character: 11 } };
    const actionsUri = 'file://' + root + '/actions.py';
    const actionSource = 'import sys\nimport os\n\ndef read(x: int = None, y: int = "wrong"):\n    return os.name, sys.version, x, y\n';
    await send({ method: 'textDocument/didOpen', params: { textDocument: {
      uri: actionsUri, languageId: 'python', version: 1, text: actionSource,
    } } });
    const issues = await receive(message => message.method === 'textDocument/publishDiagnostics'
      && message.params.uri === actionsUri && message.params.diagnostics.length >= 2, 'default parameter errors');
    async function actions(id, range, only) {
      await send({ id, method: 'textDocument/codeAction', params: {
        textDocument: { uri: actionsUri }, range, context: { diagnostics: issues.params.diagnostics, only },
      } });
      return reply(id);
    }
    async function execute(id, action) {
      assert.ok(capabilities.executeCommandProvider.commands.includes(action.command.command));
      await send({ id, method: 'workspace/executeCommand', params: action.command });
      const result = await reply(id);
      const edits = result.changes[actionsUri].slice().sort((a, b) =>
        b.range.start.line - a.range.start.line || b.range.start.character - a.range.start.character);
      return applyDocumentChanges(actionSource, edits.map(({ range, newText }) => ({ range, text: newText })));
    }
    const optional = issues.params.diagnostics.find(issue => issue.message.includes('None')).range;
    const wrongType = issues.params.diagnostics.find(issue => issue.message.includes('wrong')).range;
    const [organize] = await actions(81, optional, ['source.organizeImports']);
    assert.equal(organize.command.command, 'pyright.organizeimports');
    assert.equal(await execute(82, organize), actionSource.replace('import sys\nimport os', 'import os\nimport sys'));
    const quickFixes = await actions(83, optional, ['quickfix']);
    assert.deepEqual(quickFixes.map(action => action.command.command), ['pyright.addoptionalforparam']);
    const fixed = await execute(84, quickFixes[0]);
    assert.match(fixed, /from typing import Optional/);
    assert.match(fixed, /x: Optional\[int\] = None, y: int = "wrong"/);
    assert.deepEqual(await actions(85, wrongType, ['quickfix']), []);
    assert.deepEqual(await actions(86, optional, ['source.fixAll']), []);
    assert.deepEqual((await actions(87, optional, undefined)).map(action => action.kind), ['quickfix']);
    await send({ method: 'textDocument/didClose', params: { textDocument: { uri: actionsUri } } });
    await send({ id: 2, method: 'textDocument/hover', params });
    assert.match(JSON.stringify(await reply(2)), /calculate/);
    await send({ id: 3, method: 'textDocument/definition', params });
    assert.match(JSON.stringify(await reply(3)), /helpers\.py/);
    await send({ id: 4, method: 'textDocument/completion', params });
    const completions = await reply(4);
    assert.ok((completions.items ?? completions).some(item => item.label === 'calculate'));
    const diagnostic = await receive(item => item.method === 'textDocument/publishDiagnostics'
      && item.params.uri === uri && item.params.diagnostics.some(issue => /str/.test(issue.message)), 'initial type error');
    assert.equal(diagnostic.params.diagnostics[0].range.start.line, 2);
    await send({ id: 5, method: 'textDocument/signatureHelp', params: {
      ...params, position: { line: 1, character: 19 },
    } });
    assert.equal((await reply(5)).signatures[0].label, '(n: int) -> int');
    await send({ id: 6, method: 'textDocument/rename', params: { ...params, newName: 'compute' } });
    const edits = JSON.stringify(await reply(6));
    assert.match(edits, /main\.py/);
    assert.match(edits, /compute/);
    await send({ method: 'textDocument/didChange', params: {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: contents.get(source).replace('wrong: str', 'wrong: int') }],
    } });
    await receive(item => item.method === 'textDocument/publishDiagnostics'
      && item.params.uri === uri && item.params.diagnostics.length === 0, 'cleared diagnostic after edit');
    await send({ method: 'textDocument/didChange', params: {
      textDocument: { uri, version: 3 },
      contentChanges: [{ text: 'message=" hi 🐍"\nprint(   message )' }, {
        range: { start: { line: 0, character: 9 }, end: { line: 0, character: 10 } },
        text: '',
      }],
    } });
    await send({ id: 8, method: 'textDocument/formatting', params: {
      textDocument: { uri }, options: { tabSize: 4, insertSpaces: true },
    } });
    assert.deepEqual(await reply(8), [{
      range: { start: { line: 0, character: 0 }, end: { line: 1, character: 18 } },
      newText: 'message = "hi 🐍"\nprint(message)\n',
    }]);
    contents.set(root + '/ruff.toml', '[format]\nquote-style = "single"');
    await send({ id: 14, method: 'textDocument/formatting', params: {
      textDocument: { uri }, options: { tabSize: 4, insertSpaces: true },
    } });
    assert.equal((await reply(14))[0].newText, "message = 'hi 🐍'\nprint(message)\n");
    const rangeParams = { textDocument: { uri }, options: { tabSize: 4, insertSpaces: true },
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 18 } } };
    await send({ id: 61, method: 'textDocument/rangeFormatting', params: rangeParams });
    assert.deepEqual(await reply(61), [{ range: rangeParams.range, newText: 'print(message)' }]);
    contents.set(root + '/ruff.toml', '[format]\nexclude = ["main.py"]');
    await send({ id: 15, method: 'textDocument/formatting', params: {
      textDocument: { uri }, options: { tabSize: 4, insertSpaces: true },
    } });
    assert.deepEqual(await reply(15), []);
    await send({ id: 62, method: 'textDocument/rangeFormatting', params: rangeParams });
    assert.deepEqual(await reply(62), []);
    const stdlibUri = 'file://' + root + '/library.py';
    await send({ method: 'textDocument/didOpen', params: {
      textDocument: { uri: stdlibUri, languageId: 'python', version: 1, text: 'from json import dumps\ndumps(3)\n' },
    } });
    const definition = async (id, uri, line, character) => {
      await send({ id, method: 'textDocument/definition', params: { textDocument: { uri }, position: { line, character } } });
      const [target] = await reply(id);
      return target.targetUri ?? target.uri;
    };
    const jsonUri = await definition(9, stdlibUri, 1, 2);
    const path = new URL(jsonUri).pathname;
    assert.match(path, /^\/browser-folders\/pyright-[^/]+\/stdlib\/json\/__init__\.pyi$/);
    const text = new TextDecoder().decode(await python.stubFiles.fs('read', { path }));
    assert.match(text, /def dumps\(/);
    const line = text.split('\n').findIndex(line => line.startsWith('from typing import'));
    const typingUri = await definition(10, jsonUri, line, 6);
    assert.ok(typingUri.endsWith('/stdlib/typing.pyi'));
    assert.equal((await python.stubFiles.fs('metadata', { path })).is_writable, false);
    await assert.rejects(python.stubFiles.fs('write', { path }), /read-only/);
    const parent = path.slice(0, path.lastIndexOf('/'));
    assert.ok((await python.stubFiles.fs('read_dir', { path: parent })).includes(path));
    assert.equal(await python.stubFiles.fs('metadata', { path: parent + '/../builtins.pyi' }), null);
    // A rescan can report unchanged files alongside a new, unopened importer.
    const late = root + '/consumer.py';
    const original = contents.get(helper);
    contents.set(helper, original.replace(/int/g, 'str'));
    contents.set(late, 'from helpers import calculate\ncalculate("hi")\n');
    const watched = (path, type) => ({ uri: 'file://' + path, type });
    const sync = changes => send({ method: 'workspace/didChangeWatchedFiles', params: { changes } });
    diskWrites.length = 0;
    await sync([watched(source, 2), watched(helper, 2), watched(late, 1), watched(helper, 2)]);
    assert.deepEqual(diskWrites.map(({ method, params }) => [method, params[0].map(file => file.uri)]),
      [['pyright/createFiles', ['file://' + helper, 'file://' + late]]]);
    await send({ method: 'textDocument/didChange', params: { textDocument: { uri, version: 4 },
      contentChanges: [{ text: contents.get(source) }] } });
    await send({ id: 11, method: 'textDocument/hover', params });
    assert.match(JSON.stringify(await reply(11)), /n: str/);
    await send({ id: 12, method: 'textDocument/rename', params: { ...params, newName: 'compute' } });
    const locations = JSON.stringify(await reply(12));
    assert.match(locations, /consumer\.py/);
    assert.match(locations, /helpers\.py/);
    await sync([watched(helper, 2), watched(late, 2), watched(root + '/missing.py', 3)]);
    assert.equal(diskWrites.length, 1);
    contents.delete(late);
    await sync([watched(late, 3), watched(late, 3)]);
    assert.deepEqual(diskWrites.slice(1).map(({ method, params }) => [method, params.uri]),
      [['pyright/deleteFile', 'file://' + late]]);
    await send({ id: 13, method: 'textDocument/rename', params: { ...params, newName: 'compute' } });
    assert.doesNotMatch(JSON.stringify(await reply(13)), /consumer\.py/);
    await send({ id: 7, method: 'shutdown', params: null });
    await reply(7);
    await send({ method: 'exit', params: null });
    assert.equal((await python.processRead(id)).exitCode, 0);
  } finally {
    await python.processClose(id);
  }
});

test('formatting preserves the unchanged lines around a Python edit', () => {
  for (const [before, after] of [
    ['# header\na=1\n# trailer', '# header\na = 1\n# trailer'],
    ['a\r\nb', 'a\nb\n'], ['a\nb\n', 'a\n'], ['a\n', 'a\nb\n'],
    ['old 🐍', 'new 🐍'], ['', 'a\n'], ['a\n', ''], ['x', 'x\n'],
  ]) {
    const changes = documentReplacement(before, after);
    assert.equal(applyDocumentChanges(before, changes.map(edit => ({ ...edit, text: edit.newText }))), after);
  }
  const [edit] = documentReplacement('# header\na=1\n# trailer', '# header\na = 1\n# trailer');
  assert.deepEqual(edit, { range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } }, newText: 'a = 1\n' });
});
