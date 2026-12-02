import { parse } from '../../../editor/runtime/rust/toml/parse.js';

const configNames = ['.ruff.toml', 'ruff.toml', 'pyproject.toml'];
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
    return options;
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

// Ruff inherits only explicitly extended configurations. Resolve each reference
// relative to the file that declares it, including bases in sibling directories.
export async function projectFormatOptions(zed, root, file, fallback) {
  if (!file?.startsWith(root + '/') || file.split('/').some(part => part === '.' || part === '..')) return fallback;
  let directory = file.slice(0, file.lastIndexOf('/'));
  let options;
  let path;
  while (true) {
    for (const name of configNames) {
      path = directory + '/' + name;
      const text = await readConfig(zed, root, path);
      if (text !== undefined) options = configTable(text, path);
      if (options !== undefined) break;
    }
    if (options !== undefined) break;
    if (directory === root) return fallback;
    directory = directory.slice(0, directory.lastIndexOf('/'));
  }

  const seen = new Set();
  const chain = [];
  for (;;) {
    seen.add(path);
    if (options.format !== undefined && !isTable(options.format)) {
      throw new Error(`${path}: expected a [format] table.`);
    }
    chain.push(options);
    if (options.extend === undefined) break;
    path = extendedPath(root, path.slice(0, path.lastIndexOf('/')), options.extend);
    if (seen.has(path)) throw new Error(`Circular Ruff configuration at ${path}`);
    const text = await readConfig(zed, root, path);
    options = text === undefined ? undefined : configTable(text, path);
    if (options === undefined) throw new Error(`Missing Ruff configuration at ${path}`);
  }

  const settings = { format: {} };
  for (const options of chain.reverse()) {
    for (const key of ['line-length', 'indent-width', 'target-version', 'preview']) {
      if (Object.hasOwn(options, key)) settings[key] = options[key];
    }
    settings.format = { ...settings.format, ...options.format };
  }
  return settings;
}
