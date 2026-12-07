import { parseRepoSpec } from './github-client.js?v=gh-cli-1';
import {
  detectOriginRepoSpec,
  findRepoRoot,
  normalizePath,
  resolveInside,
  runBrowserGitCli,
} from './browser-cli-git.js?v=gh-cli-1';

const GH_VERSION = 'gh version 2.65.0 (Browser Zed)';
const decoder = new TextDecoder();

function ghHelpText() {
  return [
    'Work seamlessly with GitHub from Browser Zed.',
    '',
    'USAGE',
    '  gh <command> <subcommand> [flags]',
    '',
    'CORE COMMANDS',
    '  auth        Authenticate gh with GitHub (login, status, logout, token)',
    '  repo        Manage repositories (list, view, clone, fork, create, delete)',
    '  pr          Manage pull requests (list, view, diff, checks, create, comment, merge, close, reopen, checkout)',
    '  issue       Manage issues (list, view, create, comment, close, reopen)',
    '  release     Manage releases (list, view, create)',
    '  run         View GitHub Actions workflow runs (list)',
    '  workflow    List GitHub Actions workflows (list)',
    '  gist        Manage gists (list, create)',
    '  search      Search GitHub repositories, issues, and pull requests',
    '  api         Make an authenticated GitHub REST API request',
    '  status      Show signed-in account and browser workspaces',
    '  version     Show gh version',
    '',
    'FLAGS',
    '  -R, --repo [HOST/]OWNER/REPO   Select another repository',
    '  --help                         Show help for command',
    '',
  ].join('\n');
}

function parseFlags(tokens, { valueFlags = [], multiFlags = [], boolFlags = [] } = {}) {
  const valueSet = new Set(valueFlags);
  const multiSet = new Set(multiFlags);
  const boolSet = new Set(boolFlags);
  const flags = {};
  const multi = {};
  const positional = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '--') {
      positional.push(...tokens.slice(i + 1));
      break;
    }
    if (tok.startsWith('--') && tok.includes('=')) {
      const eq = tok.indexOf('=');
      const name = tok.slice(0, eq);
      const val = tok.slice(eq + 1);
      if (multiSet.has(name)) {
        (multi[name] ??= []).push(val);
      } else {
        flags[name] = val;
      }
      continue;
    }
    if (boolSet.has(tok)) {
      flags[tok] = true;
      continue;
    }
    if (multiSet.has(tok)) {
      const next = tokens[++i];
      if (next === undefined) throw new Error(`flag needs an argument: ${tok}`);
      (multi[tok] ??= []).push(next);
      continue;
    }
    if (valueSet.has(tok)) {
      const next = tokens[++i];
      if (next === undefined) throw new Error(`flag needs an argument: ${tok}`);
      flags[tok] = next;
      continue;
    }
    if (tok.startsWith('-') && tok.length > 1) {
      flags[tok] = true;
      continue;
    }
    positional.push(tok);
  }
  return { flags, multi, positional };
}

function firstFlag(flags, ...names) {
  for (const name of names) {
    if (flags[name] !== undefined && flags[name] !== false) return flags[name];
  }
  return undefined;
}

function allMulti(multi, ...names) {
  const out = [];
  for (const name of names) {
    if (Array.isArray(multi[name])) out.push(...multi[name]);
  }
  return out;
}

function shortDate(iso) {
  return iso ? String(iso).slice(0, 10) : '';
}

function coerceFieldValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

export async function runBrowserGhCli({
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

  if (!github) {
    err('GitHub client is unavailable.\n');
    return 1;
  }

  const tokens = [...args];
  if (!tokens.length || tokens[0] === '--help' || tokens[0] === '-h' || tokens[0] === 'help') {
    out(ghHelpText());
    return 0;
  }
  if (tokens[0] === '--version' || tokens[0] === 'version') {
    out(`${GH_VERSION}\n`);
    return 0;
  }

  const group = tokens.shift();
  const workDir = normalizePath(cwd || root);

  async function resolveRepo(explicit) {
    if (explicit) return parseRepoSpec(explicit);
    if (fs) {
      const repoRoot = await findRepoRoot(fs, workDir);
      if (repoRoot) {
        const fromConfig = await detectOriginRepoSpec(fs, repoRoot);
        if (fromConfig) return fromConfig;
        const matchedWs = github.listWorkspaces().find(w => w.root === repoRoot);
        if (matchedWs) return { owner: matchedWs.owner, repo: matchedWs.repo };
      }
    }
    const containing = github.listWorkspaces().find(w => workDir === w.root || workDir.startsWith(`${w.root}/`));
    if (containing) return { owner: containing.owner, repo: containing.repo };
    if (github.activeWorkspace) {
      return { owner: github.activeWorkspace.owner, repo: github.activeWorkspace.repo };
    }
    throw new Error('Could not determine repository. Run inside a cloned repo or pass -R owner/repo.');
  }

  try {
    switch (group) {
      case 'status': {
        if (github.signedIn) {
          out(`Signed in to github.com as @${github.user.login} (${github.user.name || github.user.login})\n`);
        } else {
          out('Not signed in to github.com. Run "gh auth login --token <PAT>" or use GitHub → Sign in with GitHub…\n');
        }
        const workspaces = github.listWorkspaces();
        if (workspaces.length) {
          out('\nCloned workspaces:\n');
          for (const ws of workspaces) {
            const active = github.activeWorkspace?.root === ws.root ? '* ' : '  ';
            out(`${active}${ws.owner}/${ws.repo} (${ws.branch}) -> ${ws.root}\n`);
          }
        }
        return 0;
      }

      case 'auth': {
        const sub = tokens.shift() || 'status';
        if (sub === 'status') {
          if (!github.signedIn) {
            err('You are not logged into any GitHub hosts. Run "gh auth login --token <PAT>" or sign in from the GitHub menu.\n');
            return 1;
          }
          out('github.com\n');
          out(`  ✓ Logged in to github.com account ${github.user.login}\n`);
          out('  - Active account: true\n');
          out('  - Git operations protocol: https\n');
          return 0;
        }
        if (sub === 'token') {
          if (!github.token) {
            err('no token found for github.com\n');
            return 1;
          }
          out(`${github.token}\n`);
          return 0;
        }
        if (sub === 'logout') {
          if (githubBridge?.signOut) githubBridge.signOut();
          else github.signOut();
          out('Logged out of github.com\n');
          return 0;
        }
        if (sub === 'login') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['--token', '-t'],
            boolFlags: ['--with-token', '--remember', '--web', '-w'],
          });
          const token = firstFlag(parsed.flags, '--token', '-t') || parsed.positional[0];
          if (token) {
            const user = await github.signInWithToken(token, { remember: Boolean(parsed.flags['--remember']) });
            githubBridge?.syncAuthToZed?.();
            out(`✓ Logged in as ${user.login}\n`);
            return 0;
          }
          if (typeof githubBridge?.openSignInDialog === 'function') {
            githubBridge.openSignInDialog();
            out('Opened GitHub Sign-In dialog.\n');
            return 0;
          }
          err('usage: gh auth login --token <personal-access-token> [--remember]\n');
          return 2;
        }
        err(`unknown auth subcommand: ${sub}\n`);
        return 2;
      }

      case 'repo': {
        const sub = tokens.shift();
        if (!sub || sub === '--help' || sub === '-h') {
          out('usage: gh repo <list|view|clone|fork|create|delete> [flags]\n');
          return 0;
        }
        if (sub === 'list') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['-L', '--limit'],
            boolFlags: ['--json'],
          });
          const owner = parsed.positional[0] || '';
          const limit = Number(firstFlag(parsed.flags, '-L', '--limit') || 30);
          const repos = await github.listRepos({ owner, limit });
          if (parsed.flags['--json']) {
            out(JSON.stringify(repos, null, 2) + '\n');
            return 0;
          }
          if (!repos.length) {
            out('No repositories found.\n');
            return 0;
          }
          for (const r of repos) {
            const vis = r.private ? 'private' : 'public';
            const desc = r.description ? ` — ${r.description}` : '';
            out(`${r.full_name}\t${vis}\t${shortDate(r.updated_at)}${desc}\n`);
          }
          return 0;
        }
        if (sub === 'view') {
          const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo'], boolFlags: ['--json'] });
          const spec = await resolveRepo(parsed.positional[0] || firstFlag(parsed.flags, '-R', '--repo'));
          const info = await github.getRepo(spec.owner, spec.repo);
          if (parsed.flags['--json']) {
            out(JSON.stringify(info, null, 2) + '\n');
            return 0;
          }
          out(`${info.full_name}\n`);
          if (info.description) out(`${info.description}\n`);
          out(`Visibility: ${info.private ? 'private' : 'public'} | Default branch: ${info.default_branch || 'main'}\n`);
          out(`Stars: ${info.stargazers_count ?? 0} | Forks: ${info.forks_count ?? 0} | Open issues: ${info.open_issues_count ?? 0}\n`);
          if (info.language) out(`Language: ${info.language}\n`);
          out(`URL: ${info.html_url}\n`);
          return 0;
        }
        if (sub === 'clone') {
          const parsed = parseFlags(tokens, { valueFlags: ['-b', '--branch'] });
          const [repoArg, dirArg] = parsed.positional;
          if (!repoArg) { err('usage: gh repo clone <owner/repo> [<directory>] [-b <branch>]\n'); return 2; }
          const gitArgs = ['clone'];
          const branch = firstFlag(parsed.flags, '-b', '--branch');
          if (branch) gitArgs.push('-b', branch);
          gitArgs.push(repoArg);
          if (dirArg) gitArgs.push(dirArg);
          return runBrowserGitCli({
            args: gitArgs,
            cwd: workDir,
            root,
            fs,
            browserGit,
            github,
            githubBridge,
            stdout,
            stderr,
          });
        }
        if (sub === 'fork') {
          const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo'], boolFlags: ['--clone'] });
          const spec = await resolveRepo(parsed.positional[0] || firstFlag(parsed.flags, '-R', '--repo'));
          const forked = await github.forkRepo(spec.owner, spec.repo);
          out(`✓ Created fork ${forked.full_name}\n${forked.html_url}\n`);
          if (parsed.flags['--clone']) {
            return runBrowserGitCli({
              args: ['clone', forked.full_name],
              cwd: workDir,
              root,
              fs,
              browserGit,
              github,
              githubBridge,
              stdout,
              stderr,
            });
          }
          return 0;
        }
        if (sub === 'create') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['-d', '--description', '--org'],
            boolFlags: ['--private', '--public', '--clone', '--add-readme'],
          });
          const rawName = parsed.positional[0];
          if (!rawName) {
            err('usage: gh repo create [<org>/]<name> [--public|--private] [-d <desc>] [--add-readme] [--clone]\n');
            return 2;
          }
          let org = firstFlag(parsed.flags, '--org') || '';
          let name = rawName;
          if (rawName.includes('/')) {
            const [prefix, repoName] = rawName.split('/');
            name = repoName;
            if (prefix && prefix !== github.user?.login) org = prefix;
          }
          const created = await github.createRepo({
            name,
            org,
            description: firstFlag(parsed.flags, '-d', '--description') || '',
            isPrivate: Boolean(parsed.flags['--private']),
            autoInit: Boolean(parsed.flags['--add-readme'] || parsed.flags['--clone']),
          });
          out(`✓ Created repository ${created.full_name}\n${created.html_url}\n`);
          if (parsed.flags['--clone']) {
            return runBrowserGitCli({
              args: ['clone', created.full_name],
              cwd: workDir,
              root,
              fs,
              browserGit,
              github,
              githubBridge,
              stdout,
              stderr,
            });
          }
          return 0;
        }
        if (sub === 'delete') {
          const parsed = parseFlags(tokens, { boolFlags: ['--yes'] });
          if (!parsed.flags['--yes']) {
            err('Pass --yes to confirm permanent repository deletion.\n');
            return 2;
          }
          const spec = await resolveRepo(parsed.positional[0]);
          await github.deleteRepo(spec.owner, spec.repo);
          out(`✓ Deleted repository ${spec.owner}/${spec.repo}\n`);
          return 0;
        }
        err(`unknown repo subcommand: ${sub}\n`);
        return 2;
      }

      case 'pr': {
        const sub = tokens.shift();
        if (!sub || sub === '--help' || sub === '-h') {
          out('usage: gh pr <list|view|diff|checks|create|comment|merge|close|reopen|checkout> [flags]\n');
          return 0;
        }
        if (sub === 'list') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['-R', '--repo', '-s', '--state', '-L', '--limit'],
            boolFlags: ['--json'],
          });
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const state = firstFlag(parsed.flags, '-s', '--state') || 'open';
          const limit = Number(firstFlag(parsed.flags, '-L', '--limit') || 30);
          const prs = (await github.listPullRequests(spec.owner, spec.repo, state)).slice(0, limit);
          if (parsed.flags['--json']) {
            out(JSON.stringify(prs, null, 2) + '\n');
            return 0;
          }
          if (!prs.length) {
            out(`No ${state} pull requests in ${spec.owner}/${spec.repo}.\n`);
            return 0;
          }
          for (const pr of prs) {
            const tag = pr.draft ? 'DRAFT' : pr.state.toUpperCase();
            out(`#${pr.number}\t${pr.title}\t${pr.head} -> ${pr.base}\t${tag}\n`);
          }
          return 0;
        }
        if (sub === 'view') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['-R', '--repo'],
            boolFlags: ['--comments', '-c', '--json'],
          });
          const num = parsed.positional[0];
          if (!num) { err('usage: gh pr view <number> [-R owner/repo] [--comments]\n'); return 2; }
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const pr = await github.getPullRequest(spec.owner, spec.repo, num);
          if (parsed.flags['--json']) {
            out(JSON.stringify(pr, null, 2) + '\n');
            return 0;
          }
          const stateLabel = pr.merged ? 'MERGED' : pr.draft ? 'DRAFT' : pr.state.toUpperCase();
          out(`${pr.title} #${pr.number}\n`);
          out(`${stateLabel} · ${pr.author} wants to merge ${pr.head} into ${pr.base}\n`);
          out(`+${pr.additions} -${pr.deletions} across ${pr.changed_files} file${pr.changed_files === 1 ? '' : 's'}\n`);
          if (pr.labels.length) out(`Labels: ${pr.labels.join(', ')}\n`);
          if (pr.body) out(`\n${pr.body}\n`);
          if (parsed.flags['--comments'] || parsed.flags['-c']) {
            const comments = await github.listIssueComments(spec.owner, spec.repo, num);
            for (const c of comments) {
              out(`\n--- @${c.author} (${shortDate(c.created_at)}) ---\n${c.body}\n`);
            }
          }
          out(`\nView on GitHub: ${pr.html_url}\n`);
          return 0;
        }
        if (sub === 'diff') {
          const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo'] });
          const num = parsed.positional[0];
          if (!num) { err('usage: gh pr diff <number> [-R owner/repo]\n'); return 2; }
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const diffText = await github.getPullRequestDiff(spec.owner, spec.repo, num);
          out(diffText.endsWith('\n') ? diffText : `${diffText}\n`);
          return 0;
        }
        if (sub === 'checks') {
          const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo'], boolFlags: ['--json'] });
          const num = parsed.positional[0];
          if (!num) { err('usage: gh pr checks <number> [-R owner/repo]\n'); return 2; }
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const pr = await github.getPullRequest(spec.owner, spec.repo, num);
          const checks = await github.listPullRequestChecks(spec.owner, spec.repo, pr.headSha || pr.head);
          if (parsed.flags['--json']) {
            out(JSON.stringify(checks, null, 2) + '\n');
            return 0;
          }
          if (!checks.length) {
            out(`No checks reported for PR #${num}.\n`);
            return 0;
          }
          for (const check of checks) {
            const icon = check.conclusion === 'success' ? '✓' : check.conclusion === 'failure' ? '✗' : '•';
            out(`${icon} ${check.name}\t${check.status}/${check.conclusion}\n`);
          }
          return 0;
        }
        if (sub === 'create') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['-R', '--repo', '-t', '--title', '-b', '--body', '-B', '--base', '-H', '--head'],
            boolFlags: ['-d', '--draft'],
          });
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const title = firstFlag(parsed.flags, '-t', '--title');
          if (!title) {
            err('usage: gh pr create --title <title> [--body <body>] [--head <branch>] [--base <branch>] [--draft]\n');
            return 2;
          }
          let head = firstFlag(parsed.flags, '-H', '--head') || '';
          let base = firstFlag(parsed.flags, '-B', '--base') || '';
          const ws = github.listWorkspaces().find(w => w.owner === spec.owner && w.repo === spec.repo);
          if (!head) head = ws?.branch || '';
          if (!base) base = ws?.defaultBranch || 'main';
          if (!head) {
            const info = await github.getRepo(spec.owner, spec.repo);
            base = base || info.default_branch || 'main';
            throw new Error('Specify --head <branch> when not inside a cloned branch.');
          }
          const pr = await github.createPullRequest({
            owner: spec.owner,
            repo: spec.repo,
            title,
            body: firstFlag(parsed.flags, '-b', '--body') || '',
            head,
            base,
            draft: Boolean(firstFlag(parsed.flags, '-d', '--draft')),
          });
          out(`${pr.html_url}\n`);
          return 0;
        }
        if (sub === 'comment') {
          const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo', '-b', '--body'] });
          const num = parsed.positional[0];
          const body = firstFlag(parsed.flags, '-b', '--body');
          if (!num || !body) { err('usage: gh pr comment <number> --body <text> [-R owner/repo]\n'); return 2; }
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const res = await github.commentPullRequest({ owner: spec.owner, repo: spec.repo, number: num, body });
          out(`${res.html_url}\n`);
          return 0;
        }
        if (sub === 'merge') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['-R', '--repo'],
            boolFlags: ['--squash', '--rebase', '--merge'],
          });
          const num = parsed.positional[0];
          if (!num) { err('usage: gh pr merge <number> [--squash|--rebase|--merge] [-R owner/repo]\n'); return 2; }
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const method = parsed.flags['--rebase'] ? 'rebase' : parsed.flags['--merge'] ? 'merge' : 'squash';
          await github.mergePullRequest({ owner: spec.owner, repo: spec.repo, number: num, method });
          out(`✓ Merged pull request #${num} (${method})\n`);
          return 0;
        }
        if (sub === 'close' || sub === 'reopen') {
          const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo'] });
          const num = parsed.positional[0];
          if (!num) { err(`usage: gh pr ${sub} <number> [-R owner/repo]\n`); return 2; }
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          await github.updatePullRequestState({
            owner: spec.owner,
            repo: spec.repo,
            number: num,
            state: sub === 'close' ? 'closed' : 'open',
          });
          out(`✓ ${sub === 'close' ? 'Closed' : 'Reopened'} pull request #${num}\n`);
          return 0;
        }
        if (sub === 'checkout') {
          const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo'] });
          const num = parsed.positional[0];
          if (!num) { err('usage: gh pr checkout <number> [-R owner/repo]\n'); return 2; }
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const pr = await github.getPullRequest(spec.owner, spec.repo, num);
          const [headOwner, headRepo] = pr.headRepo.split('/');
          const repoRoot = fs ? await findRepoRoot(fs, workDir) : null;
          if (repoRoot) {
            const ws = github.listWorkspaces().find(w => w.root === repoRoot) || {
              owner: headOwner || spec.owner,
              repo: headRepo || spec.repo,
              branch: pr.head,
              defaultBranch: pr.base,
              commitSha: '',
              treeSha: '',
              root: repoRoot,
              files: {},
            };
            const pulled = await github.pullRepo({
              workspace: { ...ws, owner: headOwner || spec.owner, repo: headRepo || spec.repo },
              branch: pr.head,
              writeFile: (p, bytes) => fs.writeFile(p, bytes),
              deleteFile: p => fs.deleteFile(p),
            });
            out(`Checked out PR #${num} (${pr.head}): ${pulled.updated} updated, ${pulled.deleted} deleted.\n`);
            return 0;
          }
          return runBrowserGitCli({
            args: ['clone', '-b', pr.head, pr.headRepo],
            cwd: workDir,
            root,
            fs,
            browserGit,
            github,
            githubBridge,
            stdout,
            stderr,
          });
        }
        err(`unknown pr subcommand: ${sub}\n`);
        return 2;
      }

      case 'issue': {
        const sub = tokens.shift();
        if (!sub || sub === '--help' || sub === '-h') {
          out('usage: gh issue <list|view|create|comment|close|reopen> [flags]\n');
          return 0;
        }
        if (sub === 'list') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['-R', '--repo', '-s', '--state', '-L', '--limit', '-l', '--label', '-a', '--assignee'],
            boolFlags: ['--json'],
          });
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const issues = await github.listIssues(spec.owner, spec.repo, {
            state: firstFlag(parsed.flags, '-s', '--state') || 'open',
            limit: Number(firstFlag(parsed.flags, '-L', '--limit') || 30),
            labels: firstFlag(parsed.flags, '-l', '--label') || '',
            assignee: firstFlag(parsed.flags, '-a', '--assignee') || '',
          });
          if (parsed.flags['--json']) {
            out(JSON.stringify(issues, null, 2) + '\n');
            return 0;
          }
          if (!issues.length) {
            out(`No matching issues in ${spec.owner}/${spec.repo}.\n`);
            return 0;
          }
          for (const item of issues) {
            const labelStr = item.labels.length ? `[${item.labels.join(', ')}]` : '';
            out(`#${item.number}\t${item.state.toUpperCase()}\t${item.title}\t${labelStr}\n`);
          }
          return 0;
        }
        if (sub === 'view') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['-R', '--repo'],
            boolFlags: ['--comments', '-c', '--json'],
          });
          const num = parsed.positional[0];
          if (!num) { err('usage: gh issue view <number> [-R owner/repo] [--comments]\n'); return 2; }
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const issue = await github.getIssue(spec.owner, spec.repo, num);
          if (parsed.flags['--json']) {
            out(JSON.stringify(issue, null, 2) + '\n');
            return 0;
          }
          out(`${issue.title} #${issue.number}\n`);
          out(`${issue.state.toUpperCase()} · opened by @${issue.author} · ${shortDate(issue.created_at)}\n`);
          if (issue.labels.length) out(`Labels: ${issue.labels.join(', ')}\n`);
          if (issue.body) out(`\n${issue.body}\n`);
          if (parsed.flags['--comments'] || parsed.flags['-c']) {
            const comments = await github.listIssueComments(spec.owner, spec.repo, num);
            for (const c of comments) {
              out(`\n--- @${c.author} (${shortDate(c.created_at)}) ---\n${c.body}\n`);
            }
          }
          out(`\nView on GitHub: ${issue.html_url}\n`);
          return 0;
        }
        if (sub === 'create') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['-R', '--repo', '-t', '--title', '-b', '--body'],
            multiFlags: ['-l', '--label', '-a', '--assignee'],
          });
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const title = firstFlag(parsed.flags, '-t', '--title');
          if (!title) { err('usage: gh issue create --title <title> [--body <body>] [-l <label>]\n'); return 2; }
          const created = await github.createIssue({
            owner: spec.owner,
            repo: spec.repo,
            title,
            body: firstFlag(parsed.flags, '-b', '--body') || '',
            labels: allMulti(parsed.multi, '-l', '--label'),
            assignees: allMulti(parsed.multi, '-a', '--assignee'),
          });
          out(`${created.html_url}\n`);
          return 0;
        }
        if (sub === 'comment') {
          const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo', '-b', '--body'] });
          const num = parsed.positional[0];
          const body = firstFlag(parsed.flags, '-b', '--body');
          if (!num || !body) { err('usage: gh issue comment <number> --body <text> [-R owner/repo]\n'); return 2; }
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const res = await github.commentIssue({ owner: spec.owner, repo: spec.repo, number: num, body });
          out(`${res.html_url}\n`);
          return 0;
        }
        if (sub === 'close' || sub === 'reopen') {
          const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo'] });
          const num = parsed.positional[0];
          if (!num) { err(`usage: gh issue ${sub} <number> [-R owner/repo]\n`); return 2; }
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          await github.updateIssueState({
            owner: spec.owner,
            repo: spec.repo,
            number: num,
            state: sub === 'close' ? 'closed' : 'open',
          });
          out(`✓ ${sub === 'close' ? 'Closed' : 'Reopened'} issue #${num}\n`);
          return 0;
        }
        err(`unknown issue subcommand: ${sub}\n`);
        return 2;
      }

      case 'release': {
        const sub = tokens.shift();
        if (!sub || sub === '--help' || sub === '-h') {
          out('usage: gh release <list|view|create> [flags]\n');
          return 0;
        }
        if (sub === 'list') {
          const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo', '-L', '--limit'], boolFlags: ['--json'] });
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const releases = await github.listReleases(spec.owner, spec.repo, {
            limit: Number(firstFlag(parsed.flags, '-L', '--limit') || 20),
          });
          if (parsed.flags['--json']) { out(JSON.stringify(releases, null, 2) + '\n'); return 0; }
          if (!releases.length) { out(`No releases in ${spec.owner}/${spec.repo}.\n`); return 0; }
          for (const r of releases) {
            const tag = r.draft ? 'Draft' : r.prerelease ? 'Pre-release' : 'Latest';
            out(`${r.tag_name}\t${r.name}\t${tag}\t${shortDate(r.published_at)}\n`);
          }
          return 0;
        }
        if (sub === 'view') {
          const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo'], boolFlags: ['--json'] });
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const rel = await github.getRelease(spec.owner, spec.repo, parsed.positional[0] || 'latest');
          if (parsed.flags['--json']) { out(JSON.stringify(rel, null, 2) + '\n'); return 0; }
          out(`${rel.name} (${rel.tag_name})\n`);
          if (rel.published_at) out(`Published: ${shortDate(rel.published_at)} by @${rel.author}\n`);
          if (rel.body) out(`\n${rel.body}\n`);
          if (rel.assets.length) {
            out('\nAssets:\n');
            for (const a of rel.assets) out(`  ${a.name} (${a.size} bytes)\n`);
          }
          out(`\nView on GitHub: ${rel.html_url}\n`);
          return 0;
        }
        if (sub === 'create') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['-R', '--repo', '-t', '--title', '-n', '--notes', '--target'],
            boolFlags: ['-d', '--draft', '-p', '--prerelease'],
          });
          const tag = parsed.positional[0];
          if (!tag) { err('usage: gh release create <tag> [-t <title>] [-n <notes>] [--draft] [--prerelease]\n'); return 2; }
          const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
          const rel = await github.createRelease({
            owner: spec.owner,
            repo: spec.repo,
            tag,
            name: firstFlag(parsed.flags, '-t', '--title') || tag,
            body: firstFlag(parsed.flags, '-n', '--notes') || '',
            draft: Boolean(firstFlag(parsed.flags, '-d', '--draft')),
            prerelease: Boolean(firstFlag(parsed.flags, '-p', '--prerelease')),
            target: firstFlag(parsed.flags, '--target') || '',
          });
          out(`${rel.html_url}\n`);
          return 0;
        }
        err(`unknown release subcommand: ${sub}\n`);
        return 2;
      }

      case 'run': {
        const sub = tokens.shift() || 'list';
        if (sub !== 'list') { err(`usage: gh run list [-R owner/repo] [-L limit] [-b branch]\n`); return 2; }
        const parsed = parseFlags(tokens, {
          valueFlags: ['-R', '--repo', '-L', '--limit', '-b', '--branch', '-s', '--status'],
          boolFlags: ['--json'],
        });
        const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
        const runs = await github.listWorkflowRuns(spec.owner, spec.repo, {
          limit: Number(firstFlag(parsed.flags, '-L', '--limit') || 20),
          branch: firstFlag(parsed.flags, '-b', '--branch') || '',
          status: firstFlag(parsed.flags, '-s', '--status') || '',
        });
        if (parsed.flags['--json']) { out(JSON.stringify(runs, null, 2) + '\n'); return 0; }
        if (!runs.length) { out(`No workflow runs in ${spec.owner}/${spec.repo}.\n`); return 0; }
        for (const r of runs) {
          const icon = r.conclusion === 'success' ? '✓' : r.conclusion === 'failure' ? '✗' : '•';
          out(`${icon} ${r.status}/${r.conclusion || 'running'}\t${r.display_title}\t${r.branch}\t${r.event}\t${r.id}\n`);
        }
        return 0;
      }

      case 'workflow': {
        const sub = tokens.shift() || 'list';
        if (sub !== 'list') { err('usage: gh workflow list [-R owner/repo]\n'); return 2; }
        const parsed = parseFlags(tokens, { valueFlags: ['-R', '--repo'], boolFlags: ['--json'] });
        const spec = await resolveRepo(firstFlag(parsed.flags, '-R', '--repo'));
        const workflows = await github.listWorkflows(spec.owner, spec.repo);
        if (parsed.flags['--json']) { out(JSON.stringify(workflows, null, 2) + '\n'); return 0; }
        if (!workflows.length) { out(`No workflows in ${spec.owner}/${spec.repo}.\n`); return 0; }
        for (const w of workflows) out(`${w.name}\t${w.state}\t${w.path}\t${w.id}\n`);
        return 0;
      }

      case 'gist': {
        const sub = tokens.shift() || 'list';
        if (sub === 'list') {
          const parsed = parseFlags(tokens, { valueFlags: ['-L', '--limit'], boolFlags: ['--json'] });
          const gists = await github.listGists({ limit: Number(firstFlag(parsed.flags, '-L', '--limit') || 20) });
          if (parsed.flags['--json']) { out(JSON.stringify(gists, null, 2) + '\n'); return 0; }
          if (!gists.length) { out('No gists found.\n'); return 0; }
          for (const g of gists) {
            out(`${g.id}\t${g.public ? 'public' : 'secret'}\t${g.files.join(', ')}\t${g.description}\n`);
          }
          return 0;
        }
        if (sub === 'create') {
          const parsed = parseFlags(tokens, {
            valueFlags: ['-d', '--desc'],
            boolFlags: ['-p', '--public'],
          });
          if (!parsed.positional.length) { err('usage: gh gist create <file...> [-d <desc>] [--public]\n'); return 2; }
          const files = {};
          for (const fileArg of parsed.positional) {
            const abs = resolveInside(root, workDir, fileArg);
            const bytes = await fs.readFile(abs);
            const name = abs.split('/').pop();
            files[name] = { content: decoder.decode(bytes) };
          }
          const created = await github.createGist({
            description: firstFlag(parsed.flags, '-d', '--desc') || '',
            isPublic: Boolean(firstFlag(parsed.flags, '-p', '--public')),
            files,
          });
          out(`${created.html_url}\n`);
          return 0;
        }
        err(`unknown gist subcommand: ${sub}\n`);
        return 2;
      }

      case 'search': {
        const sub = tokens.shift();
        const parsed = parseFlags(tokens, { valueFlags: ['-L', '--limit'], boolFlags: ['--json'] });
        const query = parsed.positional.join(' ').trim();
        const limit = Number(firstFlag(parsed.flags, '-L', '--limit') || 20);
        if (!sub || !query) {
          err('usage: gh search <repos|issues|prs> <query> [-L limit]\n');
          return 2;
        }
        if (sub === 'repos') {
          const items = await github.searchRepos(query, { limit });
          if (parsed.flags['--json']) { out(JSON.stringify(items, null, 2) + '\n'); return 0; }
          for (const r of items) out(`${r.full_name}\t★${r.stars}\t${r.language}\t${r.description}\n`);
          return 0;
        }
        if (sub === 'issues' || sub === 'prs') {
          const fullQuery = sub === 'prs' ? `${query} is:pr` : `${query} is:issue`;
          const items = await github.searchIssues(fullQuery, { limit });
          if (parsed.flags['--json']) { out(JSON.stringify(items, null, 2) + '\n'); return 0; }
          for (const item of items) out(`${item.repo}#${item.number}\t${item.state.toUpperCase()}\t${item.title}\n`);
          return 0;
        }
        err(`unknown search subcommand: ${sub}\n`);
        return 2;
      }

      case 'api': {
        const parsed = parseFlags(tokens, {
          valueFlags: ['-X', '--method'],
          multiFlags: ['-f', '--raw-field', '-F', '--field', '-H', '--header'],
        });
        const endpoint = parsed.positional[0];
        if (!endpoint) { err('usage: gh api <endpoint> [-X METHOD] [-f key=value] [-F key=typed] [-H Header:Value]\n'); return 2; }
        const rawFields = allMulti(parsed.multi, '-f', '--raw-field');
        const typedFields = allMulti(parsed.multi, '-F', '--field');
        const headerArgs = allMulti(parsed.multi, '-H', '--header');
        const headers = {};
        for (const h of headerArgs) {
          const colon = h.indexOf(':');
          if (colon > 0) headers[h.slice(0, colon).trim()] = h.slice(colon + 1).trim();
        }
        let body;
        if (rawFields.length || typedFields.length) {
          body = {};
          for (const pair of rawFields) {
            const eq = pair.indexOf('=');
            if (eq > 0) body[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
          for (const pair of typedFields) {
            const eq = pair.indexOf('=');
            if (eq > 0) body[pair.slice(0, eq)] = coerceFieldValue(pair.slice(eq + 1));
          }
        }
        const explicitMethod = firstFlag(parsed.flags, '-X', '--method');
        const method = explicitMethod || (body ? 'POST' : 'GET');
        let resolvedEndpoint = endpoint;
        if (endpoint.includes('{owner}') || endpoint.includes('{repo}')) {
          const spec = await resolveRepo();
          resolvedEndpoint = endpoint.replace(/\{owner\}/g, spec.owner).replace(/\{repo\}/g, spec.repo);
        }
        const data = await github.rawApi(resolvedEndpoint, { method, body, headers });
        if (data !== null && data !== undefined) {
          out(typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n');
        }
        return 0;
      }

      default:
        err(`unknown command "${group}" for "gh". Run "gh --help" for usage.\n`);
        return 1;
    }
  } catch (error) {
    err(`${error?.message || error}\n`);
    return 1;
  }
}
