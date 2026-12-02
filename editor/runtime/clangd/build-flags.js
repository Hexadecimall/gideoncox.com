import { BUILD_CONFIG, clangCompileOptions, isProjectRelativePath, parseBuildConfig } from '../compiler/build-settings.js?v=2';

const encoder = new TextEncoder();
const clangdConfig = /\/(?:\.clangd|compile_commands\.json|compile_flags\.txt)$/;

// Keep the generated .clangd entirely in the worker filesystem. Track native
// configuration paths so removing an override restores the browser settings.
export class ProjectFlagFiles {
  constructor(root, files) {
    this.root = root;
    this.settingsPath = root + '/' + BUILD_CONFIG;
    this.native = new Set(files.filter(([path]) => clangdConfig.test(path)).map(([path]) => path));
    this.settings = files.find(([path]) => path === this.settingsPath)?.[1];
    this.generated = this.generate();
  }

  generate() {
    if (this.native.size || !this.settings) return undefined;
    return configText(this.root, this.settings);
  }

  mirror(path, bytes, write) {
    const config = this.root + '/.clangd';
    // A repeated deletion from the client still refers to the real file.
    // It must not unlink a replacement generated inside the worker.
    if (bytes !== null || path !== config || !this.generated) write(path, bytes);
    if (path === this.settingsPath) this.settings = bytes;
    else if (!clangdConfig.test(path)) return false;
    else if (bytes === null) this.native.delete(path);
    else this.native.add(path);
    const next = this.generate();
    if (next === this.generated) return false;
    this.generated = next;
    if (!this.native.has(config)) write(config, next ? encoder.encode(next) : null);
    return true;
  }
}

export function projectBuildFlags(root, files) {
  const { generated } = new ProjectFlagFiles(root, files);
  return generated ? encoder.encode(generated) : undefined;
}

function configText(root, bytes) {
  try {
    const settings = parseBuildConfig(bytes);
    if (!['cStandard', 'cppStandard', 'defines', 'includeDirectories'].some(name => name in settings)) return undefined;
    const { cStandard, cppStandard, defines } = clangCompileOptions(settings);
    const { includeDirectories = [] } = settings;
    if (!Array.isArray(includeDirectories) || !includeDirectories.every(isProjectRelativePath)) return undefined;
    const common = [
      ...defines.map(define => `-D${define}`),
      `-I${root}`,
      ...[...includeDirectories, 'include'].map(directory => `-I${root}/${directory}`),
    ];
    // This file lives only in the clangd worker. JSON fragments are valid YAML.
    const fragments = [
      { CompileFlags: { Add: common } },
      { If: { PathMatch: '.*\\.c' }, CompileFlags: { Add: [`-std=${cStandard}`] } },
      { If: { PathMatch: '.*\\.(C|cc|cpp|cxx|c\\+\\+|CPP|hh|hpp|hxx|ixx|cppm)' },
        CompileFlags: { Add: [`-std=${cppStandard}`] } },
    ];
    return fragments.map(fragment => JSON.stringify(fragment)).join('\n---\n') + '\n';
  } catch {
    // Invalid build options are reported by Run and Build. Keep clangd available.
    return undefined;
  }
}
