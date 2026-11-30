import { isBrowserProject } from './paths.js?v=local-folders-1';

function sameBytes(first, second) {
  return first === second || (first && second && first.length === second.length
    && first.every((byte, index) => byte === second[index]));
}

// Cargo resolves against a snapshot. Only replace the version it actually read.
export function saveCargoLockfile(zed, root, update) {
  return saveCargoFile(zed, root, update, 'Cargo.lock');
}

export function saveCargoManifest(zed, root, update) {
  if (!(update.original instanceof Uint8Array)) throw new Error('Missing original Cargo manifest.');
  return saveCargoFile(zed, root, update, 'Cargo.toml');
}

async function saveCargoFile(zed, root, { path, bytes, original }, filename) {
  const parts = typeof path === 'string' ? path.split('/') : [];
  if (parts.pop() !== filename || parts.some(part =>
    !part || part === '.' || part === '..' || part === '.git' || /[\\\x00-\x1f]/.test(part))
    || !(bytes instanceof Uint8Array)) throw new Error('Invalid workspace Cargo file.');
  const absolute = `${root}/${path}`;
  const manifest = [root, ...parts, 'Cargo.toml'].join('/');
  const save = async () => {
    const folders = globalThis.zedLocalFolders;
    const mounted = folders?.rootFor(absolute);
    let current;
    if (mounted) {
      if ((await folders.entry(manifest))?.kind !== 'file') throw new Error('The Cargo workspace no longer exists.');
      if (await folders.entry(absolute)) current = await folders.read(absolute);
    } else {
      if (!isBrowserProject(root)) throw new Error('The project folder is no longer connected.');
      const entries = JSON.parse(await zed.list_browser_paths());
      if (!entries.some(entry => !entry.isDirectory && entry.path === manifest)) throw new Error('The Cargo workspace no longer exists.');
      if (entries.some(entry => entry.path === absolute)) current = await zed.read_browser_file(absolute);
    }
    if (sameBytes(current, bytes)) return;
    if (!sameBytes(current, original)) throw new Error(`${path} changed during the build. Its current contents were kept.`);
    if (mounted) await folders.write(absolute, bytes, { allowExisting: current !== undefined });
    else await zed.write_browser_file(absolute, bytes);
  };
  if (globalThis.navigator?.locks) await navigator.locks.request(`zed-cargo:${absolute}`, save);
  else await save();
}
