import { parseRepoSpec } from './github-client.js?v=gh-cli-1';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const GIT_VERSION = 'git version 2.47.0 (Browser Zed / libgit2 WASI)';

const STATUS_INDEX_NEW = 1;
const STATUS_INDEX_MODIFIED = 2;
const STATUS_INDEX_DELETED = 4;
const STATUS_INDEX_RENAMED = 8;
const STATUS_INDEX_TYPECHANGE = 16;
const STATUS_WT_NEW = 128;
const STATUS_WT_MODIFIED = 256;
const STATUS_WT_DELETED = 512;
const STATUS_WT_TYPECHANGE = 1024;
const STATUS_WT_RENAMED = 2048;
const STATUS_CONFLICTED = 32768;

export function normalizePath(path) {
  const parts = String(path ?? '').split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

export function resolveInside(root, cwd, target) {
  const cleanRoot = normalizePath(root || '/home/web');
  const raw = String(target ?? '').trim();
  const base = raw.startsWith('/') ? raw : `${cwd || cleanRoot}/${raw}`;
  const resolved = normalizePath(base);
  if (resolved !== cleanRoot && !resolved.startsWith(`${cleanRoot}/`)) {
    throw new Error(`Path is outside the workspace: ${target}`);
  }
  return resolved;
}

export function createProjectFsAdapter(project, root = '/home/web') {
  const cleanRoot = normalizePath(root || '/home/web');
  const zed = project?.zed;

  async function listViaTerminalFs(dir, out = []) {
    const children = await project.fs(cleanRoot, 'list', [dir, '1']);
    for (let i = 0; i < children.length; i += 2) {
      const childPath = children[i];
      const isDirectory = children[i + 1] === 'd';
      out.push({ path: childPath, isDirectory });
      if (isDirectory) await listViaTerminalFs(childPath, out);
    }
    return out;
  }

  return {
    root: cleanRoot,
    async listPaths() {
      if (typeof zed?.list_browser_paths === 'function') {
        return JSON.parse(await zed.list_browser_paths());
      }
      if (typeof project?.fs === 'function') {
        return listViaTerminalFs(cleanRoot, []);
      }
      return [];
    },
    async readFile(path) {
      const abs = normalizePath(path);
      if (typeof zed?.read_browser_file === 'function') {
        return new Uint8Array(await zed.read_browser_file(abs));
      }
      const [text] = await project.fs(cleanRoot, 'read', [abs]);
      return encoder.encode(text ?? '');
    },
    async writeFile(path, bytes) {
      const abs = normalizePath(path);
      const data = bytes instanceof Uint8Array ? bytes : encoder.encode(String(bytes ?? ''));
      if (typeof zed?.write_browser_file === 'function') {
        await zed.write_browser_file(abs, data);
        return;
      }
      await project.fs(cleanRoot, 'write', [abs, decoder.decode(data)]);
    },
    async deleteFile(path) {
      const abs = normalizePath(path);
      if (typeof project?.fs === 'function') {
        try {
          await project.fs(cleanRoot, 'remove', [abs, '0', '0']);
          return;
        } catch { /* fall through */ }
      }
      if (typeof globalThis.zedDatabase?.deleteFile === 'function') {
        await globalThis.zedDatabase.deleteFile(abs);
      }
    },
    async exists(path) {
      const abs = normalizePath(path);
      const entries = await this.listPaths();
      return entries.some(e => e.path === abs);
    },
  };
}

export async function findRepoRoot(fs, cwd) {
  const cleanRoot = normalizePath(fs.root || '/home/web');
  const entries = await fs.listPaths();
  const paths = new Set(entries.map(e => e.path));
  let dir = normalizePath(cwd || cleanRoot);
  while (dir === cleanRoot || dir.startsWith(`${cleanRoot}/`)) {
    if (paths.has(`${dir}/.git/HEAD`) || paths.has(`${dir}/.git`)) {
      return dir;
    }
    if (dir === cleanRoot) break;
    const slash = dir.lastIndexOf('/');
    dir = slash <= 0 ? '/' : dir.slice(0, slash);
  }
  return null;
}

export async function readRepoSnapshot(fs, repoRoot) {
  const entries = await fs.listPaths();
  const prefix = `${repoRoot}/`;
  const snapshot = [];
  const metaPaths = new Set();
  const dirSet = new Set();
  for (const entry of entries) {
    if (!entry.path.startsWith(prefix)) continue;
    const rel = entry.path.slice(prefix.length);
    if (!rel) continue;
    if (entry.isDirectory) {
      if (rel === '.git' || rel.startsWith('.git/')) dirSet.add(rel);
      continue;
    }
    try {
      const bytes = await fs.readFile(entry.path);
      snapshot.push([rel, bytes]);
      if (rel.startsWith('.git/')) metaPaths.add(rel);
    } catch { /* skip unreadable transient entry */ }
  }
  if (metaPaths.has('.git/HEAD')) {
    for (const reqDir of ['.git/objects', '.git/refs', '.git/refs/heads']) {
      if (![...metaPaths].some(p => p.startsWith(`${reqDir}/`))) {
        dirSet.add(reqDir);
      }
    }
  }
  for (const dir of dirSet) snapshot.push([dir, null]);
  return { snapshot, metaPaths };
}

async function applyReply(fs, repoRoot, reply, previousMetaPaths) {
  if (reply?.metadata) {
    const nextMeta = new Set();
    for (const [rel, bytes] of reply.metadata) {
      if (bytes === null || bytes === undefined) continue;
      nextMeta.add(rel);
      await fs.writeFile(`${repoRoot}/${rel}`, bytes);
    }
    if (previousMetaPaths) {
      for (const oldRel of previousMetaPaths) {
        if (!nextMeta.has(oldRel)) {
          await fs.deleteFile(`${repoRoot}/${oldRel}`);
        }
      }
    }
  }
  if (reply?.worktree) {
    for (const [rel, bytes] of reply.worktree.changed ?? []) {
      await fs.writeFile(`${repoRoot}/${rel}`, bytes);
    }
    for (const rel of reply.worktree.removed ?? []) {
      await fs.deleteFile(`${repoRoot}/${rel}`);
    }
  }
}

export function parseGitConfig(text) {
  const map = new Map();
  let section = '';
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const secMatch = line.match(/^\[([^\s\]"]+)(?:\s+"([^"]*)")?\]$/);
    if (secMatch) {
      section = secMatch[2] !== undefined
        ? `${secMatch[1].toLowerCase()}.${secMatch[2]}`
        : secMatch[1].toLowerCase();
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0 && section) {
      const key = line.slice(0, eq).trim().toLowerCase();
      const val = line.slice(eq + 1).trim();
      map.set(`${section}.${key}`, val);
    }
  }
  return map;
}

export function setGitConfigKey(text, fullKey, value) {
  const parts = String(fullKey ?? '').split('.');
  if (parts.length < 2) throw new Error(`Invalid config key: ${fullKey}`);
  const section = parts[0].toLowerCase();
  const key = parts[parts.length - 1].toLowerCase();
  const subsection = parts.length > 2 ? parts.slice(1, -1).join('.') : null;
  const header = subsection !== null ? `[${section} "${subsection}"]` : `[${section}]`;
  const lines = String(text ?? '').split(/\r?\n/);
  let inSection = false;
  let sectionEnd = -1;
  let updated = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const secMatch = trimmed.match(/^\[([^\s\]"]+)(?:\s+"([^"]*)")?\]$/);
    if (secMatch) {
      if (inSection) {
        sectionEnd = i;
        inSection = false;
      }
      const matchSec = secMatch[1].toLowerCase() === section;
      const matchSub = (secMatch[2] ?? null) === subsection;
      if (matchSec && matchSub) inSection = true;
      continue;
    }
    if (inSection) {
      const eq = trimmed.indexOf('=');
      if (eq > 0 && trimmed.slice(0, eq).trim().toLowerCase() === key) {
        if (value === null) {
          lines.splice(i, 1);
          i--;
        } else {
          lines[i] = `\t${key} = ${value}`;
        }
        updated = true;
        break;
      }
    }
  }

  if (!updated && value !== null) {
    if (inSection) {
      lines.push(`\t${key} = ${value}`);
    } else if (sectionEnd >= 0) {
      lines.splice(sectionEnd, 0, `\t${key} = ${value}`);
    } else {
      if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
      lines.push(header, `\t${key} = ${value}`);
    }
  }
  return lines.join('\n').replace(/\n*$/, '\n');
}

export async function readMergedGitConfig(fs, repoRoot) {
  const merged = new Map();
  const globalPath = `${normalizePath(fs.root || '/home/web')}/.gitconfig`;
  try {
    const bytes = await fs.readFile(globalPath);
    for (const [k, v] of parseGitConfig(decoder.decode(bytes))) merged.set(k, v);
  } catch { /* no global gitconfig */ }
  if (repoRoot) {
    try {
      const bytes = await fs.readFile(`${repoRoot}/.git/config`);
      for (const [k, v] of parseGitConfig(decoder.decode(bytes))) merged.set(k, v);
    } catch { /* no repo gitconfig */ }
  }
  return merged;
}

export async function detectOriginRepoSpec(fs, repoRoot) {
  if (!repoRoot) return null;
  try {
    const bytes = await fs.readFile(`${repoRoot}/.git/config`);
    const cfg = parseGitConfig(decoder.decode(bytes));
    const url = cfg.get('remote.origin.url') || cfg.get('remote.upstream.url');
    if (url) return parseRepoSpec(url);
  } catch { /* ignore */ }
  return null;
}

function parseStatusOutput(bytes) {
  const text = bytes ? decoder.decode(bytes) : '';
  if (!text) return [];
  const fields = text.split('\0');
  const items = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const code = Number(fields[i]);
    if (!Number.isFinite(code)) continue;
    items.push({ code, path: fields[i + 1], oldPath: fields[i + 2] || '' });
  }
  return items;
}

function indexChar(code) {
  if (code & STATUS_CONFLICTED) return 'U';
  if (code & STATUS_INDEX_NEW) return 'A';
  if (code & STATUS_INDEX_MODIFIED) return 'M';
  if (code & STATUS_INDEX_DELETED) return 'D';
  if (code & STATUS_INDEX_RENAMED) return 'R';
  if (code & STATUS_INDEX_TYPECHANGE) return 'T';
  return ' ';
}

function wtChar(code) {
  if (code & STATUS_CONFLICTED) return 'U';
  if (code & STATUS_WT_NEW) return '?';
  if (code & STATUS_WT_MODIFIED) return 'M';
  if (code & STATUS_WT_DELETED) return 'D';
  if (code & STATUS_WT_RENAMED) return 'R';
  if (code & STATUS_WT_TYPECHANGE) return 'T';
  return ' ';
}

function parseHeadOutput(bytes) {
  const text = bytes ? decoder.decode(bytes) : '';
  const [ref = '', oid = ''] = text.split('\0');
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '';
  return { ref, oid, branch, detached: !branch && Boolean(oid), unborn: !oid };
}

function parseBranchesOutput(bytes) {
  const text = bytes ? decoder.decode(bytes) : '';
  if (!text) return [];
  const fields = text.split('\0');
  const out = [];
  for (let i = 0; i + 6 < fields.length; i += 7) {
    out.push({
      ref: fields[i],
      isHead: fields[i + 1] === '1',
      oid: fields[i + 2],
      summary: fields[i + 3],
      timestamp: Number(fields[i + 4] || 0),
      author: fields[i + 5],
      isLocal: fields[i + 6] === '1',
    });
  }
  return out;
}

function parseRemotesOutput(bytes) {
  const text = bytes ? decoder.decode(bytes) : '';
  if (!text) return [];
  const fields = text.split('\0');
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (!fields[i]) continue;
    out.push({ name: fields[i], url: fields[i + 1] });
  }
  return out;
}

function parseRawCommit(rawText) {
  const text = String(rawText ?? '');
  const split = text.indexOf('\n\n');
  const headerText = split >= 0 ? text.slice(0, split) : text;
  const message = split >= 0 ? text.slice(split + 2) : '';
  const parents = [];
  let author = '';
  let authorDate = '';
  for (const line of headerText.split('\n')) {
    if (line.startsWith('parent ')) parents.push(line.slice(7).trim());
    else if (line.startsWith('author ')) {
      const m = line.slice(7).match(/^(.*)\s+(\d+)\s+([+-]\d{4})$/);
      if (m) {
        author = m[1].trim();
        authorDate = new Date(Number(m[2]) * 1000).toUTCString();
      } else {
        author = line.slice(7).trim();
      }
    }
  }
  return { parents, author, authorDate, message: message.replace(/\n+$/, '') };
}

function formatDiffStat(bytes) {
  const text = bytes ? decoder.decode(bytes) : '';
  if (!text) return '';
  const fields = text.split('\0');
  const rows = [];
  let totalAdd = 0;
  let totalDel = 0;
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const added = Number(fields[i] || 0);
    const deleted = Number(fields[i + 1] || 0);
    const path = fields[i + 2];
    if (!path) continue;
    totalAdd += added;
    totalDel += deleted;
    rows.push({ path, added, deleted });
  }
  if (!rows.length) return '';
  const maxLen = Math.min(48, Math.max(...rows.map(r => r.path.length)));
  const lines = rows.map(r => {
    const total = r.added + r.deleted;
    const scale = total > 30 ? 30 / total : 1;
    const plus = '+'.repeat(Math.round(r.added * scale));
    const minus = '-'.repeat(Math.round(r.deleted * scale));
    return ` ${r.path.padEnd(maxLen)} | ${String(total).padStart(4)} ${plus}${minus}`;
  });
  lines.push(` ${rows.length} file${rows.length === 1 ? '' : 's'} changed, ${totalAdd} insertion${totalAdd === 1 ? '' : 's'}(+), ${totalDel} deletion${totalDel === 1 ? '' : 's'}(-)`);
  return lines.join('\n') + '\n';
}

function toRepoRelPath(repoRoot, cwd, rawPath) {
  const abs = normalizePath(rawPath.startsWith('/') ? rawPath : `${cwd}/${rawPath}`);
  if (abs === repoRoot) return '';
  if (!abs.startsWith(`${repoRoot}/`)) {
    throw new Error(`'${rawPath}' is outside repository at '${repoRoot}'`);
  }
  return abs.slice(repoRoot.length + 1);
}

function gitHelpText() {
  return [
    'usage: git [-C <path>] [--version] [--help] <command> [<args>]',
    '',
    'Browser Zed Git (powered by libgit2 WASI + GitHub API):',
    '  start a working area:',
    '    init          Create an empty Git repository',
    '    clone         Clone a GitHub repository into a directory',
    '',
    '  work on the current change:',
    '    status        Show the working tree status',
    '    add           Add file contents to the index',
    '    restore       Restore working tree or staged files',
    '    rm            Remove files from the working tree and index',
    '',
    '  examine the history and state:',
    '    diff          Show changes between commits, index, and worktree',
    '    log           Show commit logs',
    '    show          Show commit or file object',
    '    blame         Show what revision and author last modified each line',
    '    rev-parse     Resolve revisions and repository metadata',
    '    ls-files      List files tracked in the index',
    '',
    '  grow, mark and tweak your common history:',
    '    branch        List, create, rename, or delete branches',
    '    checkout      Switch branches or create a new branch',
    '    switch        Switch branches',
    '    commit        Record changes to the repository',
    '    reset         Reset current HEAD to the specified state',
    '    stash         Stash local changes (push, list, apply, pop, drop)',
    '    tag           List, create, or delete tags',
    '',
    '  collaborate with GitHub:',
    '    remote        Manage tracked repositories',
    '    fetch         Fetch latest commit SHA from GitHub',
    '    pull          Pull updates from GitHub into the workspace',
    '    push          Commit/push changes to GitHub',
    '    config        Get and set repository or global options',
    '',
  ].join('\n');
}

async function resolveIdentity(fs, repoRoot, github) {
  const cfg = await readMergedGitConfig(fs, repoRoot);
  const name = cfg.get('user.name') || github?.user?.name || github?.user?.login || 'Zed User';
  const email = cfg.get('user.email')
    || (github?.user?.login ? `${github.user.login}@users.noreply.github.com` : 'user@localhost');
  return [name, email];
}

export async function runBrowserGitCli({
  args = [],
  cwd = '/home/web',
  root = '/home/web',
  fs,
  browserGit = globalThis.zedBrowserGit,
  github = globalThis.zedGitHub?.client,
  githubBridge = globalThis.zedGitHub,
  stdout = () => {},
  stderr = () => {},
}) {
  const out = text => stdout(String(text));
  const err = text => stderr(String(text));

  let workDir = normalizePath(cwd || root);
  const tokens = [...args];
  while (tokens.length && tokens[0].startsWith('-')) {
    const flag = tokens.shift();
    if (flag === '--version' || flag === '-v') {
      out(`${GIT_VERSION}\n`);
      return 0;
    }
    if (flag === '--help' || flag === '-h') {
      out(gitHelpText());
      return 0;
    }
    if (flag === '-C') {
      const target = tokens.shift();
      if (!target) { err('error: option `-C` expects a directory\n'); return 2; }
      workDir = resolveInside(root, workDir, target);
      continue;
    }
    if (flag.startsWith('-C')) {
      workDir = resolveInside(root, workDir, flag.slice(2));
      continue;
    }
    if (flag === '--no-pager' || flag === '-P') continue;
    err(`unknown option: ${flag}\n`);
    return 2;
  }

  const subcommand = tokens.shift();
  if (!subcommand || subcommand === 'help') {
    out(gitHelpText());
    return 0;
  }

  const requireGitEngine = () => {
    if (!browserGit || typeof browserGit.request !== 'function') {
      throw new Error('Browser Git engine is not initialized yet.');
    }
    return browserGit;
  };

  const requireRepo = async () => {
    const repoRoot = await findRepoRoot(fs, workDir);
    if (!repoRoot) {
      throw new Error('fatal: not a git repository (or any parent up to workspace root)');
    }
    return repoRoot;
  };

  const runGit = async (repoRoot, operations, input = null) => {
    const engine = requireGitEngine();
    const { snapshot, metaPaths } = await readRepoSnapshot(fs, repoRoot);
    const reply = await engine.request(snapshot, operations, input);
    await applyReply(fs, repoRoot, reply, metaPaths);
    return reply;
  };

  try {
    switch (subcommand) {
      case 'version': {
        out(`${GIT_VERSION}\n`);
        return 0;
      }

      case 'init': {
        let initialBranch = 'main';
        let targetDir = workDir;
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          if (tok === '-b' || tok === '--initial-branch') {
            initialBranch = tokens[++i] || 'main';
          } else if (tok.startsWith('--initial-branch=')) {
            initialBranch = tok.slice('--initial-branch='.length) || 'main';
          } else if (!tok.startsWith('-')) {
            targetDir = resolveInside(root, workDir, tok);
          }
        }
        const engine = requireGitEngine();
        const { snapshot, metaPaths } = await readRepoSnapshot(fs, targetDir);
        const reply = await engine.request(snapshot, [['init', initialBranch]], null);
        await applyReply(fs, targetDir, reply, metaPaths);
        out(`Initialized empty Git repository in ${targetDir}/.git/\n`);
        return 0;
      }

      case 'clone': {
        if (!github) throw new Error('GitHub client is unavailable.');
        let branch = '';
        const positional = [];
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          if (tok === '-b' || tok === '--branch') {
            branch = tokens[++i] || '';
          } else if (tok.startsWith('--branch=')) {
            branch = tok.slice('--branch='.length);
          } else if (tok === '--depth' || tok === '-o' || tok === '--origin') {
            i++; // accepted for compatibility
          } else if (tok.startsWith('-')) {
            continue;
          } else {
            positional.push(tok);
          }
        }
        if (!positional.length) {
          err('usage: git clone [-b <branch>] <repository> [<directory>]\n');
          return 2;
        }
        const { owner, repo } = parseRepoSpec(positional[0]);
        const dest = positional[1]
          ? resolveInside(root, workDir, positional[1])
          : resolveInside(root, workDir, repo);
        out(`Cloning into '${dest}'...\n`);
        const res = await github.cloneRepo({
          owner,
          repo,
          branch,
          root: dest,
          writeFile: (p, bytes) => fs.writeFile(p, bytes),
          onProgress: (done, total) => {
            if (done === total || done % 25 === 0) {
              out(`Receiving objects: ${Math.round((done / Math.max(1, total)) * 100)}% (${done}/${total})\n`);
            }
          },
        });
        if (browserGit && typeof browserGit.request === 'function') {
          const { snapshot, metaPaths } = await readRepoSnapshot(fs, dest);
          const worktreeFiles = snapshot.filter(([rel]) => !rel.startsWith('.git/'));
          const [authorName, authorEmail] = await resolveIdentity(fs, dest, github);
          const ops = [
            ['init', res.workspace.branch || res.workspace.defaultBranch || 'main'],
            ['remote-add', 'origin', `https://github.com/${owner}/${repo}.git`],
            ...worktreeFiles.map(([rel]) => ['stage', rel]),
            ['commit', authorName, authorEmail, `Cloned ${owner}/${repo}@${res.workspace.commitSha.slice(0, 7)}`, '--allow-empty'],
          ];
          const reply = await browserGit.request(worktreeFiles, ops, null);
          await applyReply(fs, dest, reply, metaPaths);
        }
        const extra = res.skipped ? ` (${res.skipped} large/extra files skipped)` : '';
        out(`Cloned ${owner}/${repo}@${res.workspace.branch} (${res.count} files)${extra}.\n`);
        return 0;
      }

      case 'status': {
        const repoRoot = await requireRepo();
        const short = tokens.includes('-s') || tokens.includes('--short') || tokens.includes('--porcelain');
        const showBranch = tokens.includes('-b') || tokens.includes('--branch');
        const reply = await runGit(repoRoot, [['head'], ['status']]);
        const head = parseHeadOutput(reply.results[0]);
        const items = parseStatusOutput(reply.results[1]);

        if (short) {
          if (showBranch) {
            out(`## ${head.branch || (head.detached ? 'HEAD (detached)' : 'No commits yet')}\n`);
          }
          for (const item of items) {
            const x = indexChar(item.code);
            const y = wtChar(item.code);
            const xy = x === ' ' && y === '?' ? '??' : `${x}${y}`;
            const label = item.oldPath ? `${item.oldPath} -> ${item.path}` : item.path;
            out(`${xy} ${label}\n`);
          }
          return 0;
        }

        if (head.branch) out(`On branch ${head.branch}\n`);
        else if (head.detached) out(`HEAD detached at ${head.oid.slice(0, 7)}\n`);
        if (head.unborn) out('\nNo commits yet\n');

        const staged = [];
        const unstaged = [];
        const untracked = [];
        for (const item of items) {
          const x = indexChar(item.code);
          const y = wtChar(item.code);
          if (x !== ' ' && x !== '?') {
            const label = x === 'A' ? 'new file:' : x === 'D' ? 'deleted:' : x === 'R' ? 'renamed:' : 'modified:';
            const target = item.oldPath ? `${item.oldPath} -> ${item.path}` : item.path;
            staged.push(`\t${label.padEnd(11)} ${target}`);
          }
          if (y === '?') {
            untracked.push(`\t${item.path}`);
          } else if (y !== ' ') {
            const label = y === 'D' ? 'deleted:' : 'modified:';
            unstaged.push(`\t${label.padEnd(11)} ${item.path}`);
          }
        }
        if (staged.length) {
          out('\nChanges to be committed:\n  (use "git restore --staged <file>..." to unstage)\n');
          out(staged.join('\n') + '\n');
        }
        if (unstaged.length) {
          out('\nChanges not staged for commit:\n  (use "git add <file>..." to update what will be committed)\n');
          out(unstaged.join('\n') + '\n');
        }
        if (untracked.length) {
          out('\nUntracked files:\n  (use "git add <file>..." to include in what will be committed)\n');
          out(untracked.join('\n') + '\n');
        }
        if (!staged.length && !unstaged.length && !untracked.length) {
          out('nothing to commit, working tree clean\n');
        }
        return 0;
      }

      case 'add': {
        const repoRoot = await requireRepo();
        let all = false;
        let updateOnly = false;
        const specs = [];
        for (const tok of tokens) {
          if (tok === '-A' || tok === '--all') all = true;
          else if (tok === '-u' || tok === '--update') updateOnly = true;
          else if (tok === '--') continue;
          else if (!tok.startsWith('-')) specs.push(tok);
        }
        if (!all && !updateOnly && !specs.length) {
          err('Nothing specified, nothing added. Try "git add ." or "git add <file>".\n');
          return 1;
        }
        const statusReply = await runGit(repoRoot, [['status']]);
        const items = parseStatusOutput(statusReply.results[0]);
        const { snapshot } = await readRepoSnapshot(fs, repoRoot);
        const existingFiles = new Set(snapshot.map(([rel]) => rel).filter(rel => !rel.startsWith('.git/')));
        const relSpecs = specs.map(s => toRepoRelPath(repoRoot, workDir, s));

        const matchesSpec = rel => {
          if (all || updateOnly) return true;
          return relSpecs.some(spec => spec === '' || rel === spec || rel.startsWith(`${spec}/`));
        };

        const ops = [];
        const queued = new Set();
        for (const item of items) {
          if (!matchesSpec(item.path)) continue;
          if (updateOnly && (item.code & STATUS_WT_NEW)) continue;
          if (item.code & STATUS_WT_DELETED) {
            ops.push(['stage-deletion', item.path]);
            queued.add(item.path);
          } else if (item.code & (STATUS_WT_NEW | STATUS_WT_MODIFIED | STATUS_WT_TYPECHANGE | STATUS_WT_RENAMED)) {
            ops.push(['stage', item.path]);
            queued.add(item.path);
          }
        }
        for (const spec of relSpecs) {
          if (spec && !queued.has(spec)) {
            if (existingFiles.has(spec)) {
              ops.push(['stage', spec]);
            } else if (![...existingFiles].some(f => f.startsWith(`${spec}/`)) && !items.some(i => i.path === spec || i.path.startsWith(`${spec}/`))) {
              throw new Error(`fatal: pathspec '${spec}' did not match any files`);
            }
          }
        }
        if (ops.length) await runGit(repoRoot, ops);
        return 0;
      }

      case 'rm': {
        const repoRoot = await requireRepo();
        const cached = tokens.includes('--cached');
        const paths = tokens.filter(t => !t.startsWith('-'));
        if (!paths.length) { err('usage: git rm [--cached] <file>...\n'); return 2; }
        const ops = [];
        for (const p of paths) {
          const rel = toRepoRelPath(repoRoot, workDir, p);
          if (!rel) throw new Error(`fatal: cannot remove repository root '${p}'`);
          ops.push(['stage-deletion', rel]);
          if (!cached) await fs.deleteFile(`${repoRoot}/${rel}`);
        }
        await runGit(repoRoot, ops);
        for (const p of paths) out(`rm '${p}'\n`);
        return 0;
      }

      case 'restore': {
        const repoRoot = await requireRepo();
        let staged = false;
        let sourceRev = '';
        const paths = [];
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          if (tok === '--staged' || tok === '-S') staged = true;
          else if (tok === '--worktree' || tok === '-W') staged = false;
          else if (tok === '-s' || tok === '--source') sourceRev = tokens[++i] || '';
          else if (tok.startsWith('--source=')) sourceRev = tok.slice('--source='.length);
          else if (tok !== '--' && !tok.startsWith('-')) paths.push(tok);
        }
        if (!paths.length) { err('usage: git restore [--staged] <pathspec>...\n'); return 2; }
        const rels = paths.map(p => toRepoRelPath(repoRoot, workDir, p));
        if (staged) {
          await runGit(repoRoot, rels.map(rel => ['unstage', rel]));
          return 0;
        }
        const readOps = rels.map(rel => (sourceRev ? ['read-tree', sourceRev, rel] : ['read-index', rel]));
        const reply = await runGit(repoRoot, readOps);
        for (let i = 0; i < rels.length; i++) {
          const bytes = reply.results[i];
          if (bytes === null) {
            throw new Error(`error: pathspec '${paths[i]}' did not match any file(s) known to git`);
          }
          await fs.writeFile(`${repoRoot}/${rels[i]}`, bytes);
        }
        return 0;
      }

      case 'commit': {
        const repoRoot = await requireRepo();
        const messages = [];
        let amend = false;
        let allowEmpty = false;
        let signoff = false;
        let stageAllTracked = false;
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          if (tok === '-m' || tok === '--message') {
            messages.push(tokens[++i] ?? '');
          } else if (tok.startsWith('-m') && tok.length > 2) {
            messages.push(tok.slice(2));
          } else if (tok.startsWith('--message=')) {
            messages.push(tok.slice('--message='.length));
          } else if (tok === '--amend') amend = true;
          else if (tok === '--allow-empty') allowEmpty = true;
          else if (tok === '-s' || tok === '--signoff') signoff = true;
          else if (tok === '-a' || tok === '--all') stageAllTracked = true;
          else if (tok === '-am' || tok === '-ma') {
            stageAllTracked = true;
            messages.push(tokens[++i] ?? '');
          }
        }
        let message = messages.join('\n\n').trim();
        if (!message && amend) {
          const showReply = await runGit(repoRoot, [['show', 'HEAD']]);
          const fields = decoder.decode(showReply.results[0]).split('\0');
          message = (fields[1] || '').trim();
        }
        if (!message) {
          err('error: commit message required (use git commit -m "your message")\n');
          return 1;
        }
        const ops = [];
        if (stageAllTracked) {
          const stReply = await runGit(repoRoot, [['status']]);
          for (const item of parseStatusOutput(stReply.results[0])) {
            if (item.code & STATUS_WT_MODIFIED) ops.push(['stage', item.path]);
            else if (item.code & STATUS_WT_DELETED) ops.push(['stage-deletion', item.path]);
          }
        }
        const [authorName, authorEmail] = await resolveIdentity(fs, repoRoot, github);
        const commitOp = ['commit', authorName, authorEmail, message];
        if (amend) commitOp.push('--amend');
        if (signoff) commitOp.push('--signoff');
        if (allowEmpty) commitOp.push('--allow-empty');
        ops.push(commitOp);
        ops.push(['head']);
        const reply = await runGit(repoRoot, ops);
        const sha = decoder.decode(reply.results[reply.results.length - 2]).replace(/\0$/, '');
        const head = parseHeadOutput(reply.results[reply.results.length - 1]);
        const subject = message.split('\n')[0];
        out(`[${head.branch || 'detached HEAD'} ${sha.slice(0, 7)}] ${subject}\n`);
        return 0;
      }

      case 'diff': {
        const repoRoot = await requireRepo();
        const staged = tokens.includes('--staged') || tokens.includes('--cached');
        const statOnly = tokens.includes('--stat');
        const nameOnly = tokens.includes('--name-only');
        const positional = tokens.filter(t => !t.startsWith('-'));
        if (positional.length >= 2) {
          const reply = await runGit(repoRoot, [['tree-diff', positional[0], positional[1], statOnly ? 'true' : 'false']]);
          out(decoder.decode(reply.results[0] ?? new Uint8Array()));
          return 0;
        }
        const mode = positional.length === 1 && positional[0] === 'HEAD'
          ? 'head-worktree'
          : staged ? 'head-index' : 'index-worktree';
        if (statOnly || nameOnly) {
          const reply = await runGit(repoRoot, [['diff-stat', mode]]);
          if (nameOnly) {
            const fields = decoder.decode(reply.results[0] ?? new Uint8Array()).split('\0');
            for (let i = 2; i < fields.length; i += 3) if (fields[i]) out(`${fields[i]}\n`);
          } else {
            out(formatDiffStat(reply.results[0]));
          }
          return 0;
        }
        const reply = await runGit(repoRoot, [['diff', mode]]);
        out(decoder.decode(reply.results[0] ?? new Uint8Array()));
        return 0;
      }

      case 'log': {
        const repoRoot = await requireRepo();
        let limit = 20;
        let oneline = false;
        let all = false;
        let grep = '';
        let targetRev = '';
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          if (tok === '--oneline') oneline = true;
          else if (tok === '--all') all = true;
          else if (tok === '-n' || tok === '--max-count') limit = Math.max(1, Number(tokens[++i] || 20));
          else if (/^-\d+$/.test(tok)) limit = Math.max(1, Number(tok.slice(1)));
          else if (tok.startsWith('--max-count=')) limit = Math.max(1, Number(tok.slice('--max-count='.length)));
          else if (tok.startsWith('--grep=')) grep = tok.slice('--grep='.length);
          else if (tok === '--grep') grep = tokens[++i] || '';
          else if (!tok.startsWith('-')) targetRev = tok;
        }

        let shas = [];
        if (grep) {
          const scope = all ? 'all' : targetRev ? 'revision' : 'all';
          const reply = await runGit(repoRoot, [['search-commits', scope, targetRev, 'ignore-case', grep]]);
          shas = decoder.decode(reply.results[0] ?? new Uint8Array()).split('\0').filter(Boolean);
        } else {
          const headReply = await runGit(repoRoot, [['head']]);
          const head = parseHeadOutput(headReply.results[0]);
          if (head.unborn && !all && !targetRev) {
            err('fatal: your current branch does not have any commits yet\n');
            return 128;
          }
          const scope = all ? 'all' : targetRev ? 'revision' : (head.branch ? 'branch' : 'revision');
          const scopeTarget = all ? '' : (targetRev || head.branch || head.oid);
          const histReply = await runGit(repoRoot, [['history', scope, scopeTarget, 'date']]);
          const fields = decoder.decode(histReply.results[0] ?? new Uint8Array()).split('\0');
          for (let i = 0; i + 2 < fields.length; i += 3) {
            if (fields[i] === 'C' && fields[i + 1]) shas.push(fields[i + 1]);
          }
        }

        const shown = shas.slice(0, limit);
        if (!shown.length) return 0;
        const readReply = await runGit(repoRoot, shown.map(sha => ['read-commit', sha]));
        for (let i = 0; i < shown.length; i++) {
          const sha = shown[i];
          const parsed = parseRawCommit(decoder.decode(readReply.results[i] ?? new Uint8Array()));
          if (oneline) {
            out(`${sha.slice(0, 7)} ${parsed.message.split('\n')[0]}\n`);
          } else {
            out(`commit ${sha}\n`);
            if (parsed.author) out(`Author: ${parsed.author}\n`);
            if (parsed.authorDate) out(`Date:   ${parsed.authorDate}\n`);
            out('\n');
            for (const line of parsed.message.split('\n')) out(`    ${line}\n`);
            out('\n');
          }
        }
        return 0;
      }

      case 'show': {
        const repoRoot = await requireRepo();
        const rev = tokens.find(t => !t.startsWith('-')) || 'HEAD';
        const colon = rev.indexOf(':');
        if (colon > 0) {
          const treeRev = rev.slice(0, colon);
          const relPath = rev.slice(colon + 1);
          const reply = await runGit(repoRoot, [['read-tree', treeRev, relPath]]);
          if (reply.results[0] === null) throw new Error(`fatal: path '${relPath}' does not exist in '${treeRev}'`);
          out(decoder.decode(reply.results[0]));
          return 0;
        }
        const reply = await runGit(repoRoot, [['show', rev], ['commit-files', rev, 'true']]);
        const [oid, msg, ts, email, author] = decoder.decode(reply.results[0] ?? new Uint8Array()).split('\0');
        out(`commit ${oid}\n`);
        out(`Author: ${author} <${email}>\n`);
        if (ts) out(`Date:   ${new Date(Number(ts) * 1000).toUTCString()}\n`);
        out('\n');
        for (const line of (msg || '').replace(/\n+$/, '').split('\n')) out(`    ${line}\n`);
        out('\n');
        const filesRaw = decoder.decode(reply.results[1] ?? new Uint8Array());
        if (filesRaw.startsWith('files\0')) {
          const parts = filesRaw.slice(6).split('\0');
          // Each entry has path followed by length-prefixed old/new payloads; list changed file paths.
          const changedPaths = [];
          let idx = 0;
          while (idx < parts.length - 1) {
            const name = parts[idx++];
            if (!name) break;
            changedPaths.push(name);
            // Skip old and new content fields
            for (let side = 0; side < 2 && idx < parts.length; side++) {
              const lenTok = parts[idx++];
              if (lenTok === '-' || lenTok === '') continue;
              idx++;
            }
          }
          if (changedPaths.length) {
            out('Changed files:\n');
            for (const p of changedPaths) out(`  ${p}\n`);
          }
        }
        return 0;
      }

      case 'branch': {
        const repoRoot = await requireRepo();
        let showAll = false;
        let showRemotes = false;
        let verbose = false;
        let del = false;
        let forceDel = false;
        let rename = false;
        const positional = [];
        for (const tok of tokens) {
          if (tok === '-a' || tok === '--all') showAll = true;
          else if (tok === '-r' || tok === '--remotes') showRemotes = true;
          else if (tok === '-v' || tok === '-vv' || tok === '--verbose') verbose = true;
          else if (tok === '-d' || tok === '--delete') del = true;
          else if (tok === '-D') { del = true; forceDel = true; }
          else if (tok === '-m' || tok === '-M' || tok === '--move') rename = true;
          else if (!tok.startsWith('-')) positional.push(tok);
        }
        if (del) {
          if (!positional.length) { err('fatal: branch name required\n'); return 1; }
          for (const name of positional) {
            await runGit(repoRoot, [['delete-branch', name, 'false', forceDel ? 'true' : 'false']]);
            out(`Deleted branch ${name}.\n`);
          }
          return 0;
        }
        if (rename) {
          if (!positional.length) { err('fatal: branch name required\n'); return 1; }
          let oldName, newName;
          if (positional.length === 1) {
            const headReply = await runGit(repoRoot, [['head']]);
            const head = parseHeadOutput(headReply.results[0]);
            if (!head.branch) throw new Error('fatal: HEAD is not on a branch');
            oldName = head.branch;
            newName = positional[0];
          } else {
            [oldName, newName] = positional;
          }
          await runGit(repoRoot, [['rename-branch', oldName, newName]]);
          out(`Renamed branch '${oldName}' to '${newName}'.\n`);
          return 0;
        }
        if (positional.length) {
          const [name, startPoint = ''] = positional;
          // Create branch without switching by restoring HEAD or creating via libgit2 create-branch then switching back
          const headReply = await runGit(repoRoot, [['head']]);
          const head = parseHeadOutput(headReply.results[0]);
          await runGit(repoRoot, [['create-branch', name, startPoint]]);
          if (head.branch && head.branch !== name) {
            await runGit(repoRoot, [['switch-branch', head.branch]]);
          }
          return 0;
        }
        const reply = await runGit(repoRoot, [['branches']]);
        const branches = parseBranchesOutput(reply.results[0]);
        for (const b of branches) {
          if (b.ref === 'HEAD' && !b.isHead) continue;
          const isRemote = b.ref.startsWith('refs/remotes/');
          if (showRemotes && !isRemote) continue;
          if (!showAll && !showRemotes && isRemote) continue;
          const label = b.ref.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\//, 'remotes/');
          const prefix = b.isHead ? '* ' : '  ';
          if (verbose) {
            out(`${prefix}${label.padEnd(20)} ${b.oid.slice(0, 7)} ${b.summary}\n`);
          } else {
            out(`${prefix}${label}\n`);
          }
        }
        return 0;
      }

      case 'checkout':
      case 'switch': {
        const repoRoot = await requireRepo();
        let create = false;
        const positional = [];
        let afterDash = false;
        const filePaths = [];
        for (const tok of tokens) {
          if (tok === '--') { afterDash = true; continue; }
          if (afterDash) { filePaths.push(tok); continue; }
          if (tok === '-b' || tok === '-B' || tok === '-c' || tok === '-C' || tok === '--create') create = true;
          else if (!tok.startsWith('-')) positional.push(tok);
        }
        if (filePaths.length) {
          const rels = filePaths.map(p => toRepoRelPath(repoRoot, workDir, p));
          const rev = positional[0] || '';
          const reply = await runGit(repoRoot, rels.map(rel => (rev ? ['read-tree', rev, rel] : ['read-index', rel])));
          for (let i = 0; i < rels.length; i++) {
            if (reply.results[i] === null) throw new Error(`error: pathspec '${filePaths[i]}' did not match any file(s)`);
            await fs.writeFile(`${repoRoot}/${rels[i]}`, reply.results[i]);
          }
          return 0;
        }
        const target = positional[0];
        if (!target) {
          err(`usage: git ${subcommand} [${subcommand === 'switch' ? '-c' : '-b'} <new-branch>] <branch>\n`);
          return 2;
        }
        if (create) {
          await runGit(repoRoot, [['create-branch', target, positional[1] || '']]);
          out(`Switched to a new branch '${target}'\n`);
        } else {
          await runGit(repoRoot, [['switch-branch', target]]);
          out(`Switched to branch '${target}'\n`);
        }
        return 0;
      }

      case 'reset': {
        const repoRoot = await requireRepo();
        let mode = 'mixed';
        const positional = [];
        let afterDash = false;
        const paths = [];
        for (const tok of tokens) {
          if (tok === '--') { afterDash = true; continue; }
          if (afterDash) { paths.push(tok); continue; }
          if (tok === '--soft') mode = 'soft';
          else if (tok === '--mixed') mode = 'mixed';
          else if (tok === '--hard') mode = 'hard';
          else if (!tok.startsWith('-')) positional.push(tok);
        }
        if (paths.length) {
          const rels = paths.map(p => toRepoRelPath(repoRoot, workDir, p));
          await runGit(repoRoot, rels.map(rel => ['unstage', rel]));
          return 0;
        }
        const rev = positional[0] || 'HEAD';
        if (mode === 'hard') {
          const before = await runGit(repoRoot, [['index-paths']]);
          const beforePaths = decoder.decode(before.results[0] ?? new Uint8Array()).split('\0').filter(Boolean);
          await runGit(repoRoot, [['reset', 'mixed', rev]]);
          const after = await runGit(repoRoot, [['index-paths'], ['resolve', 'HEAD']]);
          const afterPaths = decoder.decode(after.results[0] ?? new Uint8Array()).split('\0').filter(Boolean);
          const headSha = decoder.decode(after.results[1] ?? new Uint8Array()).replace(/\0$/, '');
          const afterSet = new Set(afterPaths);
          for (const oldPath of beforePaths) {
            if (!afterSet.has(oldPath)) await fs.deleteFile(`${repoRoot}/${oldPath}`);
          }
          if (afterPaths.length) {
            const readReply = await runGit(repoRoot, afterPaths.map(p => ['read-head', p]));
            for (let i = 0; i < afterPaths.length; i++) {
              if (readReply.results[i] !== null) {
                await fs.writeFile(`${repoRoot}/${afterPaths[i]}`, readReply.results[i]);
              }
            }
          }
          out(`HEAD is now at ${headSha.slice(0, 7)}\n`);
          return 0;
        }
        await runGit(repoRoot, [['reset', mode, rev]]);
        return 0;
      }

      case 'stash': {
        const repoRoot = await requireRepo();
        const action = tokens[0] && !tokens[0].startsWith('-') ? tokens.shift() : 'push';
        if (action === 'list') {
          const reply = await runGit(repoRoot, [['stash-list']]);
          const raw = decoder.decode(reply.results[0] ?? new Uint8Array());
          for (const line of raw.split('\n')) {
            if (!line) continue;
            const [ref, , , msg] = line.split('\0');
            out(`${ref}: ${msg || ''}\n`);
          }
          return 0;
        }
        if (action === 'push' || action === 'save') {
          let message = '';
          let stagedOnly = false;
          const paths = [];
          for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];
            if (tok === '-m' || tok === '--message') message = tokens[++i] || '';
            else if (tok === '-S' || tok === '--staged') stagedOnly = true;
            else if (!tok.startsWith('-')) {
              if (action === 'save' && !message) message = tok;
              else paths.push(toRepoRelPath(repoRoot, workDir, tok));
            }
          }
          if (stagedOnly) {
            await runGit(repoRoot, [['stash-staged', message]]);
          } else {
            await runGit(repoRoot, [['stash-save', message, ...paths]]);
          }
          out('Saved working directory and index state.\n');
          return 0;
        }
        if (action === 'apply' || action === 'pop' || action === 'drop') {
          const rawIdx = tokens.find(t => !t.startsWith('-')) || '0';
          const m = rawIdx.match(/^(?:stash@\{(\d+)\}|(\d+))$/);
          const idx = m ? (m[1] ?? m[2]) : '0';
          await runGit(repoRoot, [[`stash-${action}`, idx]]);
          out(`${action === 'drop' ? 'Dropped' : 'Applied'} stash@{${idx}}.\n`);
          return 0;
        }
        err(`usage: git stash [push [-m <msg>] [--staged] | list | apply [n] | pop [n] | drop [n]]\n`);
        return 2;
      }

      case 'remote': {
        const repoRoot = await requireRepo();
        const action = tokens[0] && !tokens[0].startsWith('-') ? tokens.shift() : 'list';
        if (action === 'list') {
          const verbose = tokens.includes('-v') || tokens.includes('--verbose');
          const reply = await runGit(repoRoot, [['remotes']]);
          for (const r of parseRemotesOutput(reply.results[0])) {
            if (verbose) {
              out(`${r.name}\t${r.url} (fetch)\n${r.name}\t${r.url} (push)\n`);
            } else {
              out(`${r.name}\n`);
            }
          }
          return 0;
        }
        if (action === 'add') {
          const [name, url] = tokens;
          if (!name || !url) { err('usage: git remote add <name> <url>\n'); return 2; }
          await runGit(repoRoot, [['remote-add', name, url]]);
          return 0;
        }
        if (action === 'remove' || action === 'rm') {
          const [name] = tokens;
          if (!name) { err('usage: git remote remove <name>\n'); return 2; }
          await runGit(repoRoot, [['remote-remove', name]]);
          return 0;
        }
        if (action === 'get-url') {
          const name = tokens[0] || 'origin';
          const reply = await runGit(repoRoot, [['remotes']]);
          const found = parseRemotesOutput(reply.results[0]).find(r => r.name === name);
          if (!found) throw new Error(`error: No such remote '${name}'`);
          out(`${found.url}\n`);
          return 0;
        }
        if (action === 'set-url') {
          const [name, url] = tokens;
          if (!name || !url) { err('usage: git remote set-url <name> <url>\n'); return 2; }
          await runGit(repoRoot, [['remote-remove', name], ['remote-add', name, url]]);
          return 0;
        }
        err(`usage: git remote [-v | add <name> <url> | remove <name> | get-url <name> | set-url <name> <url>]\n`);
        return 2;
      }

      case 'rev-parse': {
        const repoRoot = await requireRepo();
        if (tokens.includes('--show-toplevel')) {
          out(`${repoRoot}\n`);
          return 0;
        }
        if (tokens.includes('--is-inside-work-tree')) {
          out('true\n');
          return 0;
        }
        const abbrev = tokens.includes('--abbrev-ref');
        const short = tokens.includes('--short');
        const rev = tokens.find(t => !t.startsWith('-')) || 'HEAD';
        if (abbrev && rev === 'HEAD') {
          const reply = await runGit(repoRoot, [['head']]);
          const head = parseHeadOutput(reply.results[0]);
          out(`${head.branch || 'HEAD'}\n`);
          return 0;
        }
        const reply = await runGit(repoRoot, [['resolve', rev]]);
        const oid = decoder.decode(reply.results[0] ?? new Uint8Array()).replace(/\0$/, '');
        out(`${short ? oid.slice(0, 7) : oid}\n`);
        return 0;
      }

      case 'ls-files': {
        const repoRoot = await requireRepo();
        const reply = await runGit(repoRoot, [['index-paths']]);
        const paths = decoder.decode(reply.results[0] ?? new Uint8Array()).split('\0').filter(Boolean);
        for (const p of paths) out(`${p}\n`);
        return 0;
      }

      case 'blame': {
        const repoRoot = await requireRepo();
        const target = tokens.find(t => !t.startsWith('-'));
        if (!target) { err('usage: git blame <file>\n'); return 2; }
        const rel = toRepoRelPath(repoRoot, workDir, target);
        const content = await fs.readFile(`${repoRoot}/${rel}`);
        const lines = decoder.decode(content).split('\n');
        const resolved = await runGit(repoRoot, [['resolve', 'HEAD']]);
        const headOid = decoder.decode(resolved.results[0] ?? new Uint8Array()).replace(/\0$/, '');
        const reply = await runGit(repoRoot, [['blame-revision', rel, headOid]]);
        const fields = decoder.decode(reply.results[0] ?? new Uint8Array()).split('\0');
        const hunks = [];
        const lengths = { H: 15, M: 2, P: 4, T: 2 };
        for (let i = 0; i < fields.length - 1;) {
          const kind = fields[i++];
          const len = lengths[kind];
          if (!len) break;
          if (kind === 'H') hunks.push(fields.slice(i, i + len));
          i += len;
        }
        for (const h of hunks) {
          const sha = (h[0] || '').slice(0, 8);
          const start = Number(h[1] || 1);
          const count = Number(h[2] || 0);
          const author = (h[7] || 'unknown').slice(0, 16).padEnd(16);
          for (let offset = 0; offset < count; offset++) {
            const lineNum = start + offset;
            const text = lines[lineNum - 1] ?? '';
            out(`${sha} (${author} ${String(lineNum).padStart(4)}) ${text}\n`);
          }
        }
        return 0;
      }

      case 'tag': {
        const repoRoot = await requireRepo();
        const del = tokens.includes('-d') || tokens.includes('--delete');
        const positional = tokens.filter(t => !t.startsWith('-'));
        if (del) {
          const name = positional[0];
          if (!name) { err('fatal: tag name required\n'); return 1; }
          await fs.deleteFile(`${repoRoot}/.git/refs/tags/${name}`);
          out(`Deleted tag '${name}'\n`);
          return 0;
        }
        if (positional.length) {
          const [name, rev = 'HEAD'] = positional;
          const reply = await runGit(repoRoot, [['resolve', rev]]);
          const oid = decoder.decode(reply.results[0] ?? new Uint8Array()).replace(/\0$/, '');
          await fs.writeFile(`${repoRoot}/.git/refs/tags/${name}`, encoder.encode(`${oid}\n`));
          return 0;
        }
        const entries = await fs.listPaths();
        const prefix = `${repoRoot}/.git/refs/tags/`;
        const tags = entries
          .filter(e => !e.isDirectory && e.path.startsWith(prefix))
          .map(e => e.path.slice(prefix.length))
          .sort();
        for (const t of tags) out(`${t}\n`);
        return 0;
      }

      case 'config': {
        const isGlobal = tokens.includes('--global');
        const list = tokens.includes('-l') || tokens.includes('--list');
        const unset = tokens.includes('--unset');
        const positional = tokens.filter(t => !t.startsWith('-'));
        const repoRoot = isGlobal ? null : await findRepoRoot(fs, workDir);
        const configPath = isGlobal
          ? `${normalizePath(fs.root || '/home/web')}/.gitconfig`
          : repoRoot ? `${repoRoot}/.git/config` : `${normalizePath(fs.root || '/home/web')}/.gitconfig`;

        if (list) {
          const cfg = isGlobal
            ? parseGitConfig(await fs.readFile(configPath).then(b => decoder.decode(b)).catch(() => ''))
            : await readMergedGitConfig(fs, repoRoot);
          for (const [k, v] of cfg) out(`${k}=${v}\n`);
          return 0;
        }
        const [key, value] = positional;
        if (!key) { err('usage: git config [--global] [--list] <key> [<value>]\n'); return 2; }
        if (unset) {
          const existing = await fs.readFile(configPath).then(b => decoder.decode(b)).catch(() => '');
          await fs.writeFile(configPath, encoder.encode(setGitConfigKey(existing, key, null)));
          return 0;
        }
        if (value === undefined) {
          const cfg = await readMergedGitConfig(fs, repoRoot);
          const found = cfg.get(key.toLowerCase());
          if (found === undefined) return 1;
          out(`${found}\n`);
          return 0;
        }
        const existing = await fs.readFile(configPath).then(b => decoder.decode(b)).catch(() => '');
        await fs.writeFile(configPath, encoder.encode(setGitConfigKey(existing, key, value)));
        return 0;
      }

      case 'fetch': {
        if (!github) throw new Error('GitHub client is unavailable.');
        const repoRoot = await requireRepo();
        const remoteName = tokens.find(t => !t.startsWith('-')) || 'origin';
        const branchArg = tokens.filter(t => !t.startsWith('-'))[1] || '';
        const remReply = await runGit(repoRoot, [['remotes'], ['head']]);
        const remote = parseRemotesOutput(remReply.results[0]).find(r => r.name === remoteName);
        if (!remote) throw new Error(`fatal: '${remoteName}' does not appear to be a git repository`);
        const { owner, repo } = parseRepoSpec(remote.url);
        const head = parseHeadOutput(remReply.results[1]);
        const info = await github.fetchRemote({ owner, repo, branch: branchArg || head.branch });
        await fs.writeFile(`${repoRoot}/.git/refs/remotes/${remoteName}/${info.branch}`, encoder.encode(`${info.commitSha}\n`));
        out(`From https://github.com/${owner}/${repo}\n * branch ${info.branch} -> ${remoteName}/${info.branch} (${info.commitSha.slice(0, 7)})\n`);
        return 0;
      }

      case 'pull': {
        if (!github) throw new Error('GitHub client is unavailable.');
        const repoRoot = await requireRepo();
        const positional = tokens.filter(t => !t.startsWith('-'));
        const remoteName = positional[0] || 'origin';
        const branchArg = positional[1] || '';
        const remReply = await runGit(repoRoot, [['remotes'], ['head']]);
        const remote = parseRemotesOutput(remReply.results[0]).find(r => r.name === remoteName);
        const head = parseHeadOutput(remReply.results[1]);
        let ws = github.listWorkspaces().find(w => w.root === repoRoot);
        if (!ws) {
          if (!remote) throw new Error(`fatal: '${remoteName}' does not appear to be a git repository`);
          const { owner, repo } = parseRepoSpec(remote.url);
          ws = {
            owner,
            repo,
            branch: branchArg || head.branch || 'main',
            defaultBranch: head.branch || 'main',
            commitSha: '',
            treeSha: '',
            root: repoRoot,
            files: {},
          };
        }
        const res = await github.pullRepo({
          workspace: ws,
          branch: branchArg || head.branch || ws.branch,
          writeFile: (p, bytes) => fs.writeFile(p, bytes),
          deleteFile: p => fs.deleteFile(p),
        });
        if (res.upToDate) {
          out('Already up to date.\n');
          return 0;
        }
        out(`Updating ${ws.owner}/${ws.repo}@${res.workspace.branch}: ${res.updated} file${res.updated === 1 ? '' : 's'} updated, ${res.deleted} deleted.\n`);
        return 0;
      }

      case 'push': {
        if (!github) throw new Error('GitHub client is unavailable.');
        if (!github.signedIn) {
          githubBridge?.openSignInDialog?.();
          throw new Error('fatal: authentication required. Run "gh auth login --with-token" or sign in via GitHub → Sign in with GitHub…');
        }
        const repoRoot = await requireRepo();
        const force = tokens.includes('-f') || tokens.includes('--force');
        const positional = tokens.filter(t => !t.startsWith('-'));
        const remoteName = positional[0] || 'origin';
        const branchArg = positional[1] || '';
        const remReply = await runGit(repoRoot, [['remotes'], ['head']]);
        const remote = parseRemotesOutput(remReply.results[0]).find(r => r.name === remoteName);
        const head = parseHeadOutput(remReply.results[1]);
        let ws = github.listWorkspaces().find(w => w.root === repoRoot);
        if (!ws) {
          if (!remote) throw new Error(`fatal: no configured push destination '${remoteName}'`);
          const { owner, repo } = parseRepoSpec(remote.url);
          const refInfo = await github.fetchRemote({ owner, repo, branch: branchArg || head.branch });
          const commit = await github.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${refInfo.commitSha}`);
          ws = github.saveWorkspace({
            owner,
            repo,
            branch: refInfo.branch,
            defaultBranch: refInfo.defaultBranch,
            commitSha: refInfo.commitSha,
            treeSha: commit.tree.sha,
            root: repoRoot,
            files: {},
            clonedAt: Date.now(),
          });
        }
        const diff = await github.computeChanges(ws, () => fs.listPaths(), p => fs.readFile(p));
        if (!diff.all.length) {
          out('Everything up-to-date\n');
          return 0;
        }
        let commitMessage = `Push ${diff.all.length} file${diff.all.length === 1 ? '' : 's'} from Browser Zed`;
        if (!head.unborn) {
          try {
            const showReply = await runGit(repoRoot, [['show', 'HEAD']]);
            const [, msg] = decoder.decode(showReply.results[0] ?? new Uint8Array()).split('\0');
            if (msg?.trim()) commitMessage = msg.trim();
          } catch { /* fallback message */ }
        }
        const targetBranch = (branchArg || head.branch || ws.branch).replace(/^refs\/heads\//, '');
        const isNewBranch = targetBranch !== ws.branch;
        const result = await github.commitAndPush({
          workspace: ws,
          message: commitMessage,
          changes: diff.all,
          newBranch: isNewBranch ? targetBranch : '',
          force,
        });
        out(`To https://github.com/${ws.owner}/${ws.repo}.git\n`);
        out(`   ${ws.commitSha.slice(0, 7)}..${result.commitSha.slice(0, 7)}  ${targetBranch} -> ${targetBranch}\n`);
        return 0;
      }

      default:
        err(`git: '${subcommand}' is not a git command. See 'git --help'.\n`);
        return 1;
    }
  } catch (error) {
    err(`${error?.message || error}\n`);
    return 1;
  }
}
