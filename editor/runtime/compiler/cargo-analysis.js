// Keep the exact --extern names Cargo supplied, including renames and parallel crate versions.
const registryPrefix = '/cargo-home/registry/src/';
const target = 'wasm32-wasip1';

export class CargoAnalysis {
  constructor() {
    this.invocations = new Map();
  }

  record({ cwd, args }) {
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
    this.invocations.set(source.startsWith('/') ? source : cwd + '/' + source, { deps, cfg });
  }

  snapshot(messages, directoryAt) {
    const libraries = [];
    const links = [];
    const filenames = new Map();
    const artifacts = messages.filter(item => item.reason === 'compiler-artifact'
      && this.invocations.has(item.target.src_path));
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
      let size = 0;
      function collect(directory, prefix) {
        for (const [name, entry] of directory.contents) {
          if (size > remaining || files.length > slots) break;
          if (!name || name === '.' || name === '..' || /[\\/\x00-\x1f]/.test(name)) continue;
          const path = prefix + '/' + name;
          if (entry.contents) collect(entry, path);
          else if (name.endsWith('.rs') && entry.data) {
            size += entry.data.byteLength;
            files.push([path, entry.data]);
          }
        }
      }
      const directory = directoryAt(base);
      if (directory?.contents) collect(directory, base);
      if (size > remaining || files.length > slots || !files.some(([path]) => path === source)) continue;
      remaining -= size;
      slots -= files.length;
      libraries.push({ source, base, name: item.target.name.replaceAll('-', '_'), edition: item.target.edition,
        cfg: this.invocations.get(source).cfg, files });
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
