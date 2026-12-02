import assert from 'node:assert/strict';
import test from 'node:test';
import { projectFormatOptions } from '../assets/js/zed/ruff-project.js';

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
  assert.deepEqual(await read(), { 'indent-width': 2, format: { 'line-ending': 'cr-lf', 'quote-style': 'single' } });
  files.set(root + '/src/pyproject.toml', '[project]\nname="example"\n[tool.ruff]\nline-length=60');
  assert.deepEqual(await read(), { 'line-length': 60, format: {} });
  files.clear();
  assert.equal(await read(), fallback);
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
  assert.equal(await projectFormatOptions(fs, root, root + '/../main.py', fallback), fallback);
});
