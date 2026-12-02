export function resolveCargoPath(value, root, cwd) {
  const path = value.startsWith('/') ? value : cwd + '/' + value;
  const segments = [];
  for (const part of path.split('/')) {
    if (part === '..') segments.pop();
    else if (part && part !== '.') segments.push(part);
  }
  const absolute = '/' + segments.join('/');
  if (absolute !== root && !absolute.startsWith(root + '/')) {
    throw new Error('The Cargo path is outside the open project.');
  }
  return absolute;
}

export class CargoManifestError extends Error {
  exitCode = 101;
}

// Cargo run forwards everything after its first positional argument to the binary.
const runValueOptions = new Set(['--package', '--bin', '--example', '--features', '--jobs',
  '--profile', '--target', '--target-dir', '--message-format', '--color', '--config', '--lockfile-path']);

function runOptionTakesValue(arg) {
  return runValueOptions.has(arg) || /^-[vqr]*[pFjZ]$/.test(arg);
}

export function cargoNetworkOptions(command, args) {
  const config = [];
  let offline = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--' || (command === 'run' && (arg === '-' || !arg.startsWith('-')))) break;
    if (arg === '--offline' || arg === '--frozen') offline = true;
    if (arg === '--config' && i + 1 < args.length) config.push(arg, args[++i]);
    else if (arg.startsWith('--config=')) config.push(arg);
    else if (command === 'run' && runOptionTakesValue(arg) && args[i + 1] && !args[i + 1].startsWith('-')) i++;
  }
  return { offline, config };
}

export function selectCargoManifest(action, args, root, cwd) {
  let script;
  const programArgs = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--' || (action === 'run' && (arg === '-' || !arg.startsWith('-')))) {
      programArgs.push(...args.slice(i));
      break;
    }
    const short = /^-([vqr]*)m(.*)$/.exec(arg);
    if (arg === '--manifest-path' || arg.startsWith('--manifest-path=') || short) {
      if (script) throw new Error('Specify --manifest-path once.');
      const separate = arg === '--manifest-path' || short?.[2] === '';
      const inline = short ? short[2].replace(/^=/, '') : arg.slice('--manifest-path='.length);
      const value = separate ? args[++i] : inline;
      if (!value || (separate && value.startsWith('-'))) throw new Error('Expected a path after --manifest-path.');
      script = resolveCargoPath(value, root, cwd);
      if (!script.endsWith('/Cargo.toml')) throw new CargoManifestError('Choose a Cargo.toml inside the open project.');
      if (short?.[1]) programArgs.push('-' + short[1]);
      continue;
    }
    programArgs.push(arg);
    if (action === 'run' && runOptionTakesValue(arg)
      && args[i + 1] !== undefined && !args[i + 1].startsWith('-')) {
      programArgs.push(args[++i]);
    }
  }
  return { script, programArgs };
}

const sharedFlags = new Set(['--dev', '--build', '--offline', '--frozen', '--locked', '--dry-run', '-n']);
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
    const attached = /^(-[pF])=?(.+)$/.exec(arg);
    const equal = arg.indexOf('=');
    const flag = attached ? attached[1] : equal < 0 ? arg : arg.slice(0, equal);
    if (!['--config', '--target', '-p', '--package'].includes(flag) && !(action === 'add' && addValues.has(flag))) {
      throw new Error(`Unsupported browser option for cargo ${action}: ${flag}`);
    }
    const value = attached?.[2] ?? (equal < 0 ? args[++index] : arg.slice(equal + 1));
    if (!value || value.startsWith('-')) throw new Error(`${flag} requires a value.`);
    result.push(flag, flag === '--path' ? '/workspace' + resolveCargoPath(value, root, cwd).slice(root.length) : value);
  }
  return result;
}
