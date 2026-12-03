import { isBrowserProject } from './paths.js?v=local-folders-1';

function sameBytes(first, second) {
  return first === second || (first && second && first.length === second.length
    && first.every((byte, index) => byte === second[index]));
}

// Cargo resolves against a snapshot. Only replace the version it actually read.
export function saveCargoLockfile(zed, root, update) {
  return saveCargoDependencyEdit(zed, root, [], update);
}

export function saveCargoManifest(zed, root, update) {
  return saveCargoDependencyEdit(zed, root, [update]);
}

export async function saveCargoDependencyEdit(zed, root, manifests, lockfile) {
  const files = manifests.map(update => {
    if (!(update.original instanceof Uint8Array)) throw new Error('Missing original Cargo manifest.');
    return cargoFile(zed, root, update, 'Cargo.toml');
  });
  if (lockfile) files.push(cargoFile(zed, root, lockfile, 'Cargo.lock'));
  return saveCargoFiles(files);
}

// Explicit compiler outputs use the snapshot rustc read. A later edit in the
// project must survive even if a different output has already been written.
export function saveCargoOutputs(zed, root, outputs, manifest) {
  return saveCargoFiles(outputs.map(([path, bytes, original]) =>
    cargoFile(zed, root, { path, bytes, original }, undefined, manifest)));
}

async function saveCargoFiles(files) {
  const paths = files.map(file => file.path).sort();
  if (new Set(paths).size !== paths.length) throw new Error('Duplicate workspace Cargo file.');

  async function commit() {
    // Check the entire set before changing the first file. Single-file builds
    // need only the check immediately before their write.
    if (files.length > 1) {
      for (const file of files) await file.needsWrite();
    }
    const written = [];
    try {
      for (const file of files) {
        if (await file.needsWrite()) {
          await file.write(file.bytes);
          written.push(file);
        }
      }
    } catch (error) {
      for (const file of written.reverse()) {
        if (!sameBytes(await file.read(), file.bytes)) continue;
        if (file.original === undefined) await file.remove();
        else await file.write(file.original);
      }
      throw error;
    }
  }
  function acquire(index) {
    if (!globalThis.navigator?.locks || index === paths.length) return commit();
    return navigator.locks.request(`zed-cargo:${paths[index]}`, () => acquire(index + 1));
  }
  return acquire(0);
}

function cargoFile(zed, root, { path, bytes, original }, filename, workspaceManifest) {
  const parts = typeof path === 'string' ? path.split('/') : [];
  if (!parts.length || (filename && parts.at(-1) !== filename) || parts.some(part =>
    !part || part === '.' || part === '..' || part === '.git' || /[\\\x00-\x1f]/.test(part))
    || !(bytes instanceof Uint8Array)) throw new Error('Invalid workspace Cargo file.');
  parts.pop();
  const absolute = `${root}/${path}`;
  const manifest = workspaceManifest ?? [root, ...parts, 'Cargo.toml'].join('/');
  const folders = globalThis.zedLocalFolders;
  const mounted = folders?.rootFor(absolute);
  const read = async () => {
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
    return current;
  };
  const needsWrite = async () => {
    const current = await read();
    if (sameBytes(current, bytes)) return false;
    if (!sameBytes(current, original)) throw new Error(`${path} changed during the build. Its current contents were kept.`);
    return true;
  };
  const write = data => mounted
    ? folders.write(absolute, data, { allowExisting: original !== undefined })
    : zed.write_browser_file(absolute, data);
  const remove = () => mounted
    ? folders.fs('remove_file', { path: absolute })
    : zed.terminal_project_fs(root, 'remove', JSON.stringify([absolute, '0', '0']));
  return { path: absolute, bytes, original, read, needsWrite, write, remove };
}
