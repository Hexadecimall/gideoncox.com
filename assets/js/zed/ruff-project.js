import { parse } from '../../../editor/runtime/rust/toml/parse.js';

const configNames = ['.ruff.toml', 'ruff.toml', 'pyproject.toml'];
const formatterKeys = [
  'exclude', 'extend-exclude', 'extension', 'format', 'indent-width', 'line-length',
  'per-file-target-version', 'preview', 'required-version', 'target-version',
];
const decoder = new TextDecoder('utf-8', { fatal: true });

async function readConfig(zed, root, path) {
  const folders = globalThis.zedLocalFolders;
  if (folders?.rootFor(path)) {
    const handle = await folders.entry(path);
    if (handle?.kind !== 'file') return;
    return decoder.decode(await (await handle.getFile()).arrayBuffer());
  }
  const [kind] = JSON.parse(await zed.terminal_project_fs(root, 'metadata', JSON.stringify([path])));
  if (kind === 'f') return decoder.decode(await zed.read_browser_file(path));
}

function configTable(text, path) {
  try {
    const data = parse(text);
    const options = path.endsWith('/pyproject.toml') ? data.tool?.ruff : data;
    if (options !== undefined && !isTable(options)) throw new Error('Expected a Ruff options table.');
    return {
      path,
      options,
      requiresPython: path.endsWith('/pyproject.toml')
        ? data.project?.['requires-python'] ?? data.project?.requires_python : undefined,
    };
  } catch (error) {
    throw new Error(`${path}: ${error.message}`);
  }
}

function isTable(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.prototype.toString.call(value) === '[object Object]';
}

function extendedPath(root, directory, value) {
  if (typeof value !== 'string' || !value || /[\\\x00-\x1f]/u.test(value) || /^[~$]/u.test(value)) {
    throw new Error('Ruff extend requires a path inside this project.');
  }
  const path = value.startsWith('/') ? value : directory + '/' + value;
  if (!path.startsWith(root + '/')) throw new Error('Ruff configuration extends outside this project.');
  const parts = [];
  for (const part of path.slice(root.length + 1).split('/')) {
    if (part === '..') {
      if (!parts.length) throw new Error('Ruff configuration extends outside this project.');
      parts.pop();
    } else if (part && part !== '.') parts.push(part);
  }
  return root + '/' + parts.join('/');
}

// Preserve the directory of every layer. Ruff resolves globs relative to the
// declaring configuration before it combines the settings from an extend chain.
export async function projectFormatOptions(zed, root, file, fallback) {
  const defaults = { root, layers: [{ options: fallback }] };
  if (!file?.startsWith(root + '/') || file.split('/').some(part => part === '.' || part === '..')) return defaults;

  const configs = new Map();
  async function load(path) {
    if (!configs.has(path)) {
      const text = await readConfig(zed, root, path);
      configs.set(path, text === undefined ? undefined : configTable(text, path));
    }
    return configs.get(path);
  }

  let directory = file.slice(0, file.lastIndexOf('/'));
  let selected;
  let requiresPython;
  while (true) {
    for (const name of configNames) {
      const config = await load(directory + '/' + name);
      if (config?.options !== undefined) {
        selected = config;
        break;
      }
      requiresPython ??= config?.requiresPython;
    }
    if (selected) break;
    if (directory === root) return { ...defaults, requiresPython };
    directory = directory.slice(0, directory.lastIndexOf('/'));
  }

  const layers = [];
  const seen = new Set();
  let config = selected;
  for (;;) {
    const { path, options = {} } = config;
    if (seen.has(path)) throw new Error(`Circular Ruff configuration at ${path}`);
    seen.add(path);
    if (options.format !== undefined && !isTable(options.format)) {
      throw new Error(`${path}: expected a [format] table.`);
    }
    // Lint-only paths can refer to the host environment. The worker needs
    // just the options used by Ruff's formatter and file resolver.
    const formatOptions = Object.fromEntries(formatterKeys.filter(key => Object.hasOwn(options, key))
      .map(key => [key, options[key]]));
    layers.push({ path, options: formatOptions, requiresPython: config.requiresPython });
    if (options.extend === undefined) break;
    const next = extendedPath(root, path.slice(0, path.lastIndexOf('/')), options.extend);
    config = await load(next);
    if (!config) throw new Error(`Missing Ruff configuration at ${next}`);
  }

  const project = { root: directory, layers };
  if (layers.some(layer => layer.options['target-version'] !== undefined || layer.requiresPython)) return project;
  // Search from the selected configuration, which can be above the source.
  while (true) {
    // As in Ruff, an unreadable optional fallback does not invalidate a
    // successfully loaded ruff.toml. Errors in a selected config still surface.
    const pyproject = await load(directory + '/pyproject.toml').catch(() => undefined);
    if (pyproject?.requiresPython) return { ...project, requiresPython: pyproject.requiresPython };
    if (directory === root) return project;
    directory = directory.slice(0, directory.lastIndexOf('/'));
  }
}
