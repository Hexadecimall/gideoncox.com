// Keep saved editor tabs tied to the clangd build that supplied their headers.
export const CLANGD_VERSION = 'bd2be1eee5604a6ea2097136cb118479e978076ead7866421ad0b3340530d34c';
export const SDK_ROOT = '/browser-folders/clangd-' + CLANGD_VERSION.slice(0, 12);

export function isSdkPath(path) {
  return typeof path === 'string' && (path === SDK_ROOT || path.startsWith(SDK_ROOT + '/'));
}

export function sdkSourcePath(path) {
  if (!isSdkPath(path)) return;
  const relative = path.slice(SDK_ROOT.length).replace(/\/$/, '');
  if (relative.split('/').slice(1).some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part))) return;
  if (['', '/usr', '/usr/lib'].includes(relative) || /^\/usr\/(?:include|lib\/clang)(?:\/|$)/.test(relative)) return relative || '/';
}
