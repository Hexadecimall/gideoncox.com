import assert from 'node:assert/strict';
import test from 'node:test';
import { cargoDiagnostics } from '../editor/runtime/compiler/rust-diagnostics.js';
import { fileUri, RustDiagnostics, sourceDigest } from '../editor/runtime/rust/diagnostics.js';

const path = '/home/web/ws/crate/src/test #1.rs';
const uri = fileUri(path);
const encoder = new TextEncoder();

test('Cargo diagnostics map primary spans to UTF-16 workspace ranges', async () => {
  const cwd = '/home/web/ws';
  const text = 'let x = "🙂"; broken();\n';
  const location = { file_name: './src/test #1.rs', is_primary: true,
    line_start: 1, line_end: 1, column_start: 14, column_end: 20 };
  const message = { level: 'error', code: { code: 'E0425' }, message: 'missing function', spans: [location] };
  const files = await cargoDiagnostics(cwd, [[path, encoder.encode(text)]], [
    { directory: '/workspace/crate', message },
    { directory: '/cargo-home/registry/src/external', message },
  ]);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, path);
  assert.equal(files[0].digest, await sourceDigest(text));
  const [item] = files[0].items;
  assert.equal(item.code, 'E0425');
  assert.equal(item.source, 'rustc');
  assert.deepEqual(item.range, { start: { line: 0, character: 14 }, end: { line: 0, character: 20 } });
});

test('Cargo problems merge with analyzer problems and clear on source changes or a clean build', async () => {
  let source = 'invalid();';
  let version = 1;
  const published = [];
  const diagnostics = new RustDiagnostics(message => published.push(message), key => key === uri ? source : undefined,
    () => version);
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } };
  const analyzer = { source: 'rust-analyzer', message: 'analyzer warning', range, severity: 2 };
  const compiler = { source: 'rustc', message: 'missing function', code: 'E0425', range, severity: 1 };
  const result = [{ path, digest: await sourceDigest(source), items: [compiler, { ...compiler }] }];
  diagnostics.initialize();
  diagnostics.fromAnalyzer({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: [analyzer] } });
  await diagnostics.replace(result);
  assert.deepEqual(published.at(-1).params.diagnostics, [compiler, analyzer]);
  await diagnostics.replace([]);
  assert.deepEqual(published.at(-1).params.diagnostics, [analyzer]);
  await diagnostics.replace(result);
  source = 'fn valid() {}';
  version++;
  diagnostics.invalidate(uri);
  assert.deepEqual(published.at(-1).params.diagnostics, []);
  await diagnostics.replace(result);
  assert.deepEqual(published.at(-1).params.diagnostics, []);
});

test('Rust offers versioned Quick Fix edits for a complete, unchanged compiler suggestion', async () => {
  const cwd = '/home/web/ws';
  const second = '/home/web/ws/crate/src/helper.rs';
  const secondUri = fileUri(second);
  const source = new Map([[uri, '"🙂"; true\n'], [secondUri, 'false\n']]);
  const published = [];
  const diagnostics = new RustDiagnostics(message => published.push(message), key => source.get(key), key => key === uri ? 3 : undefined);
  const span = { file_name: 'src/test #1.rs', is_primary: true,
    line_start: 1, line_end: 1, column_start: 6, column_end: 10 };
  const fix = { ...span, suggested_replacement: 'flag', suggestion_applicability: 'MachineApplicable' };
  const helper = { ...fix, file_name: 'src/helper.rs', column_start: 1, column_end: 6, suggested_replacement: 'true' };
  const files = await cargoDiagnostics(cwd, [[path, encoder.encode(source.get(uri))],
    [second, encoder.encode(source.get(secondUri))]], [{ directory: '/workspace/crate', message: {
      level: 'warning', code: { code: 'clippy::bool_comparison' }, message: 'simplify expression', spans: [span],
      children: [
        { message: 'Simplify both expressions', spans: [fix, helper] },
        { message: 'Uncertain replacement', spans: [{ ...fix, suggestion_applicability: 'MaybeIncorrect' }] },
        { message: 'Replacement outside the project', spans: [fix, { ...helper, file_name: '../helper.rs' }] },
      ],
    } }]);
  diagnostics.initialize();
  await diagnostics.replace(files);
  const [diagnostic] = published.at(-1).params.diagnostics;
  assert.equal(diagnostic.fixes, undefined);
  const cursor = { line: 0, character: 8 };
  const params = { textDocument: { uri }, range: { start: cursor, end: cursor }, context: { only: ['quickfix'] } };
  const [action] = await diagnostics.quickFixes(params);
  assert.deepEqual(action, { title: 'Simplify both expressions', kind: 'quickfix', diagnostics: [diagnostic], edit: {
    documentChanges: [
      { textDocument: { uri, version: 3 }, edits: [{ range: diagnostic.range, newText: 'flag' }] },
      { textDocument: { uri: secondUri, version: null }, edits: [{ range: {
        start: { line: 0, character: 0 }, end: { line: 0, character: 5 },
      }, newText: 'true' }] },
    ],
  } });
  assert.equal((await diagnostics.quickFixes(params)).length, 1);
  assert.deepEqual(await diagnostics.quickFixes({ ...params, context: { only: ['refactor'] } }), []);
  source.set(secondUri, 'edited\n');
  assert.deepEqual(await diagnostics.quickFixes(params), []);
});

test('Rust links a call to its declaration and drops stale notes when either file changes', async () => {
  const cwd = '/home/web/project';
  const main = cwd + '/app/src/main.rs';
  const helper = cwd + '/shared/api #1.rs';
  const mainUri = fileUri(main);
  const helperUri = fileUri(helper);
  const sources = new Map([[mainUri, 'accept("no");'], [helperUri, 'fn accept(_: usize) {}']]);
  const call = { file_name: './src/main.rs', is_primary: true, label: 'expected usize',
    line_start: 1, column_start: 8, line_end: 1, column_end: 12 };
  const definition = { ...call, file_name: 'src/../../shared/api #1.rs', line_start: 1, column_start: 4, column_end: 10 };
  const result = await cargoDiagnostics(cwd, [[main, encoder.encode(sources.get(mainUri))],
    [helper, encoder.encode(sources.get(helperUri))]], [
    { directory: '/workspace/app', message: { level: 'error', message: 'type mismatch', code: { code: 'E0308' },
      spans: [call, { ...call, is_primary: false, label: 'incorrect argument', column_start: 1, column_end: 7 }],
      children: [
        { message: 'function defined here', spans: [definition] },
        { message: 'outside mount', spans: [{ ...definition, file_name: '../../workspace/shared/api #1.rs' }] },
      ] } },
  ]);
  const reports = new Map();
  const bridge = new RustDiagnostics(({ params }) => reports.set(params.uri, params.diagnostics),
    uri => sources.get(uri), () => undefined);
  bridge.initialize();
  await bridge.replace(result);
  const [error] = reports.get(mainUri);
  const [hint] = reports.get(helperUri);
  assert.equal(error.message, 'type mismatch\nexpected usize');
  assert.deepEqual(error.relatedInformation.map(info => info.message), ['incorrect argument', 'function defined here']);
  assert.deepEqual(error.relatedInformation[1].location, { uri: helperUri, range: hint.range });
  assert.equal(hint.severity, 4);
  assert.equal(hint.message, 'function defined here');
  assert.deepEqual(hint.relatedInformation[0].location, { uri: mainUri, range: error.range });
  assert.equal('links' in error, false);

  bridge.invalidate(helperUri);
  assert.deepEqual(reports.get(helperUri), []);
  assert.deepEqual(reports.get(mainUri)[0].relatedInformation.map(info => info.message), ['incorrect argument']);
  await bridge.replace(result);
  sources.set(mainUri, 'accept(1);');
  bridge.invalidate(mainUri);
  assert.deepEqual(reports.get(mainUri), []);
  assert.deepEqual(reports.get(helperUri), []);
  await bridge.replace(result);
  assert.deepEqual(reports.get(helperUri), []);
});

test('Rust accepts parent segments inside a workspace for primary locations and fixes', async () => {
  const file = '/home/web/shared.rs';
  const span = { file_name: 'src/../../shared.rs', is_primary: true,
    line_start: 1, column_start: 1, line_end: 1, column_end: 2 };
  const [result] = await cargoDiagnostics('/home/web', [[file, encoder.encode('x')]], [{
    directory: '/workspace/member', message: { level: 'warning', message: 'unused',
      spans: [span, { ...span, file_name: '../../workspace/shared.rs' }],
      children: [{ message: 'rename', spans: [{ ...span, suggested_replacement: '_x', suggestion_applicability: 'MachineApplicable' }] }] },
  }]);
  assert.equal(result.path, file);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].fixes[0].files[0].path, file);
});

test('Cargo dependency metadata resolves matching notes under the WASI current directory', async () => {
  const root = '/home/web/nested';
  const line = 'pub fn hello(_: usize) {}';
  const paths = ['app.rs', 'api/lib.rs', 'sysroot/lib.rs', 'cargo-home/lib.rs'];
  const files = paths.map(name => [root + '/' + name, encoder.encode(line + '\r\n')]);
  const span = { file_name: 'app.rs', is_primary: true, line_start: 1, line_end: 1,
    column_start: 8, column_end: 13, text: [{ text: line }] };
  const note = { ...span, file_name: '/api/lib.rs', suggested_replacement: 'other',
    suggestion_applicability: 'MachineApplicable' };
  const children = [note, { ...note, text: [{ text: 'different source' }] },
    { ...note, file_name: '/sysroot/lib.rs' }, { ...note, file_name: '/cargo-home/lib.rs' },
    { ...note, file_name: '/../nested/api/lib.rs' }].map(s => ({ message: 'declared here', spans: [s] }));
  const results = await cargoDiagnostics('/home/web', files, [{ directory: '/workspace/nested',
    message: { level: 'error', message: 'type error', spans: [span, note], children } }]);
  const [primary, hint] = results;
  assert.equal(primary.path, root + '/app.rs');
  assert.equal(primary.items[0].links.length, 1);
  assert.equal(primary.items[0].fixes, undefined);
  assert.equal(hint.path, root + '/api/lib.rs');
  assert.deepEqual(hint.items.map(item => item.severity), [4]);
});
