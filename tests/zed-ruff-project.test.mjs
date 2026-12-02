import assert from 'node:assert/strict';
import test from 'node:test';
import { projectFormatOptions } from '../assets/js/zed/ruff-project.js';

import { readFile } from 'node:fs/promises';
import { initSync, formatProjectFile, formatProjectRange } from '../assets/vendor/ruff/0.17.6-range-1/ruff_wasm.js';

initSync({ module: await readFile(new URL('../assets/vendor/ruff/0.17.6-range-1/ruff_wasm_bg.wasm', import.meta.url)) });
const root = '/home/web/project';
const source = root + '/src/main.py';
const fallback = { 'indent-width': 8, format: { 'indent-style': 'tab' } };

function workspace(files) {
  return {
    terminal_project_fs: async (_, operation, args) => {
      assert.equal(operation, 'metadata');
      const [path] = JSON.parse(args);
      assert.ok(path.startsWith(root + '/'));
      return JSON.stringify(files.has(path) ? ['f'] : []);
    },
    read_browser_file: async path => new TextEncoder().encode(files.get(path)),
  };
}

test('Ruff discovers the nearest settings and follows explicit config inheritance', async () => {
  const files = new Map([
    [root + '/src/pyproject.toml', '[project]\nname = "example"'],
    [root + '/ruff.toml', 'indent-width = 5'],
    [root + '/.ruff.toml', 'extend = "configs/style.toml"\n[format]\nquote-style = "single"'],
    [root + '/configs/style.toml', 'extend = "../base.toml"\n[format]\nquote-style = "double"'],
    [root + '/base.toml', 'indent-width = 2\n[format]\nline-ending = "cr-lf"'],
  ]);
  const read = () => projectFormatOptions(workspace(files), root, source, fallback);
  assert.equal(formatProjectFile('if True:\n    print("hi")', source, await read()), "if True:\r\n  print('hi')\r\n");
  files.set(root + '/src/pyproject.toml', '[project]\nname="example"\n[tool.ruff]\nline-length=60');
  assert.deepEqual((await read()).layers.map(layer => layer.options), [{ 'line-length': 60 }]);
  files.clear();
  assert.deepEqual((await read()).layers, [{ options: fallback }]);
});

test('Ruff configuration errors preserve the open document and stay inside the worktree', async () => {
  const files = new Map();
  const fs = workspace(files);
  const config = root + '/src/ruff.toml';
  for (const [contents, error] of [
    ['extend = "ruff.toml"', /Circular/],
    ['extend = "../missing.toml"', /Missing/],
    ['extend = "../../outside.toml"', /outside/],
    ['[format', /ruff\.toml/],
    ['format = 9', /expected a \[format\]/],
  ]) {
    files.set(config, contents);
    await assert.rejects(projectFormatOptions(fs, root, source, fallback), error);
  }
  assert.deepEqual((await projectFormatOptions(fs, root, root + '/../main.py', fallback)).layers, [{ options: fallback }]);
});

test('Ruff resolves exclusions relative to each config and checks excluded parents before parsing', async () => {
  const files = new Map([
    [root + '/ruff.toml', 'extend = "configs/base.toml"\nextend-exclude = ["**/{old,new}/gen?.py"]'],
    [root + '/configs/base.toml', 'extend-exclude = ["generated/shard[0-9]"]\n[format]\nexclude = ["*.skip.py"]'],
  ]);
  async function run(name, text) {
    const path = root + '/' + name;
    return formatProjectFile(text, path, await projectFormatOptions(workspace(files), root, path, fallback));
  }
  for (const path of ['src/old/gen1.py', 'configs/generated/shard4/deep/a.py', 'src/bad.skip.py', '.venv/lib/a.py']) {
    assert.equal(await run(path, 'incomplete ('), 'incomplete (');
  }
  for (const path of ['src/new/gen12.py', 'generated/shard4/a.py', 'src/main.py']) {
    assert.equal(await run(path, 'a=3'), 'a = 3\n');
  }
  files.set(root + '/ruff.toml', 'exclude = []');
  assert.equal(await run('.venv/lib/a.py', 'a=3'), 'a = 3\n');
});

test('Ruff formats stubs and uses per-file targets and project Python requirements', async () => {
  const files = new Map([[root + '/pyproject.toml',
    '[project]\nrequires-python = ">=3.8, <4"\n[tool.ruff]\nline-length = 45\n[tool.ruff.per-file-target-version]\n"modern.py" = "py311"']]);
  const format = async (name, text) => {
    const path = root + '/' + name;
    return formatProjectFile(text, path, await projectFormatOptions(workspace(files), root, path, fallback));
  };
  const block = 'with open("first-long-filename") as a, open("second-long-filename") as b:\n    pass';
  assert.match(await format('modern.py', block), /^with \(\n/);
  assert.match(await format('legacy.py', block), /^with open\(/);
  files.set(root + '/ruff.toml', 'line-length = 45');
  assert.match(await format('legacy.py', block), /^with open\(/);
  const stub = 'def first(): ...\ndef second(): ...\nanswer=42';
  assert.match(await format('types.pyi', stub), /second\(\): \.\.\.\n\nanswer = 42/);
  assert.match(await format('types.py', stub), /second\(\): \.\.\.\n\n\nanswer = 42/);
});

test('Ruff returns the enclosing statement in UTF-16 without touching its neighbors', async () => {
  const project = await projectFormatOptions(workspace(new Map()), root, source, {});
  const text = 'unused = "🌲"; val=  [1,  2]\r\nnext=  2\r\n';
  const range = { start: { line: 0, character: 16 }, end: { line: 0, character: 25 } };
  assert.deepEqual(formatProjectRange(text, source, project, range), {
    range: { start: { line: 0, character: 14 }, end: { line: 0, character: 28 } },
    newText: 'val = [1, 2]',
  });
  assert.equal(formatProjectRange('wrong = (\nnext= 1\n', source, project, {
    start: { line: 1, character: 0 }, end: { line: 1, character: 5 },
  }), null);
});
