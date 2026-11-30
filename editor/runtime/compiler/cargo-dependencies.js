// Cargo runs against a snapshot mounted at /workspace. Resolve --path from
// the terminal's current directory, then give Cargo the path inside that mount.
function dependencyPath(value, root, cwd) {
  const path = value.startsWith('/') ? value : cwd + '/' + value;
  const segments = [];
  for (const part of path.split('/')) {
    if (part === '..') segments.pop();
    else if (part && part !== '.') segments.push(part);
  }
  const absolute = '/' + segments.join('/');
  if (absolute !== root && !absolute.startsWith(root + '/')) {
    throw new Error('The dependency path is outside the open project.');
  }
  return '/workspace' + absolute.slice(root.length);
}

const sharedFlags = new Set(['--dev', '--build']);
const addFlags = new Set(['--optional', '--no-optional', '--default-features', '--no-default-features']);
const addValues = new Set(['--path', '--rename', '--features', '-F']);

export function cargoDependencyArgs(action, args, root, cwd) {
  const result = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith('-') || sharedFlags.has(arg) || (action === 'add' && addFlags.has(arg))) {
      result.push(arg);
      continue;
    }
    const attached = /^-p=?(.+)$/.exec(arg);
    const equal = arg.indexOf('=');
    const flag = attached ? '-p' : equal < 0 ? arg : arg.slice(0, equal);
    if (!['--target', '-p', '--package'].includes(flag) && !(action === 'add' && addValues.has(flag))) {
      throw new Error(`Unsupported browser option for cargo ${action}: ${flag}`);
    }
    const value = attached?.[1] ?? (equal < 0 ? args[++index] : arg.slice(equal + 1));
    if (!value || value.startsWith('-')) throw new Error(`${flag} requires a value.`);
    result.push(flag, flag === '--path' ? dependencyPath(value, root, cwd) : value);
  }
  return result;
}
