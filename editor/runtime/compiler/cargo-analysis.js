import { sourceDigest } from '../rust/diagnostics.js?v=quickfix-1';

// Keep the exact --extern names Cargo supplied, including renames and parallel crate versions.
const registryPrefix = '/cargo-home/registry/src/';
const target = 'wasm32-wasip1';

function collectFiles(directory, prefix, accept, files, space) {
  let complete = true;
  for (const [name, entry] of directory.contents) {
    if (!name || name === '.' || name === '..' || /[\\/\x00-\x1f]/.test(name)) continue;
    const path = prefix + '/' + name;
    if (entry.contents) {
      if (!collectFiles(entry, path, accept, files, space)) complete = false;
    } else if (entry.data && accept(name)) {
      if (space.slots === 0) return false;
      if (entry.data.byteLength > space.bytes) {
        complete = false;
        continue;
      }
      space.bytes -= entry.data.byteLength;
      space.slots--;
      files.push([path, entry.data]);
    }
  }
  return complete;
}

export class CargoAnalysis {
  constructor() {
    this.invocations = new Map();
  }

  record({ cwd, args, env }) {
    if (!args.includes('--target') || args[args.indexOf('--target') + 1] !== target || !args.some(arg => arg.startsWith('--emit='))) return;
    const source = args.find(arg => arg.endsWith('.rs') && !arg.startsWith('-'));
    if (!source) return;
    const deps = [];
    const cfg = [];
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === '--cfg') cfg.push(args[i + 1]);
      if (args[i] === '--extern') {
        const [name, file] = args[i + 1].split('=');
        if (file && /^[A-Za-z_]\w*$/.test(name)) deps.push([name, file]);
      }
    }
    const outDir = env.find(value => value.startsWith('OUT_DIR='))?.slice('OUT_DIR='.length);
    this.invocations.set(source.startsWith('/') ? source : cwd + '/' + source, { deps, cfg, outDir });
  }

  async snapshot(messages, directoryAt) {
    const libraries = [];
    const links = [];
    const filenames = new Map();
    const artifacts = messages.filter(item => item.reason === 'compiler-artifact'
      && this.invocations.has(item.target.src_path));
    const scripts = new Map(messages.filter(item => item.reason === 'build-script-executed')
      .map(item => [item.out_dir, item]));
    let remaining = 8 * 1024 * 1024;
    let slots = 4000;
    for (const item of artifacts) {
      const base = item.manifest_path.slice(0, -'/Cargo.toml'.length);
      const source = item.target.src_path;
      if (!item.target.crate_types.some(type => type === 'lib' || type === 'rlib')) continue;
      if (source.startsWith('/workspace/')) {
        // Path and vendored libraries are already present in the editor's worktree.
        for (const path of item.filenames) filenames.set(path, source);
        continue;
      }
      if (!base.startsWith(registryPrefix) || !source.startsWith(base + '/')) continue;
      const files = [];
      const space = { bytes: remaining, slots };
      const directory = directoryAt(base);
      const rustSource = name => name.endsWith('.rs');
      if (!directory?.contents || !collectFiles(directory, base, rustSource, files, space) || !files.some(([path]) => path === source)) continue;
      const invocation = this.invocations.get(source);
      const library = { source, base, name: item.target.name.replaceAll('-', '_'), edition: item.target.edition,
        cfg: invocation.cfg, files };
      const script = scripts.get(invocation.outDir);
      if (script && script.package_id === item.package_id && script.out_dir.startsWith('/build/')) {
        const output = directoryAt(script.out_dir);
        const start = files.length;
        if (output?.contents) {
          // Reserve space for Rust definitions before copying auxiliary include files.
          collectFiles(output, '', rustSource, files, space);
          collectFiles(output, '', name => !rustSource(name), files, space);
        }
        // Rebuilding identical output should reopen the same editor buffer. Keep
        // different generated contents and configurations in distinct directories.
        const entries = files.slice(start).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
        const fingerprints = [];
        for (const [path, bytes] of entries) fingerprints.push([path, await sourceDigest(bytes)]);
        const key = JSON.stringify([item.package_id, script.out_dir, script.env, invocation.cfg, fingerprints]);
        const outDir = '/cargo-home/registry/out/' + await sourceDigest(key);
        for (let i = start; i < files.length; i++) files[i][0] = outDir + files[i][0];
        library.outDir = outDir;
        library.env = Object.fromEntries(script.env.map(([name, value]) => {
          const inOutput = value === script.out_dir || value.startsWith(script.out_dir + '/');
          return [name, inOutput ? outDir + value.slice(script.out_dir.length) : value];
        }));
      }
      remaining = space.bytes;
      slots = space.slots;
      libraries.push(library);
      for (const path of item.filenames) filenames.set(path, source);
    }
    for (const { target: { src_path: source }, features } of artifacts) {
      const deps = this.invocations.get(source).deps.filter(([, file]) => filenames.has(file))
        .map(([name, file]) => [name, filenames.get(file)]);
      if (source.startsWith('/workspace/') && Array.isArray(features)) {
        // Cargo's resolved features include forwarding, renames and disabled defaults.
        links.push({ source, deps, features });
      } else if (deps.length) links.push({ source, deps });
    }
    return { libraries, links };
  }
}
