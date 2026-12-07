import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { GitHubClient, bytesToBase64, gitBlobSha } from '../assets/js/zed/github-client.js';
import { runBrowserGitCli } from '../assets/js/zed/browser-cli-git.js';
import { runBrowserGhCli } from '../assets/js/zed/browser-cli-gh.js';
import { BrowserShellBridge } from '../assets/js/zed/browser-shell.js';
import { BrowserTerminalProject } from '../assets/js/zed/terminal-project.js';
import { WorkerHost } from './fixtures/zed-worker-host.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function memoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
  };
}

function memoryFs(root = '/home/web') {
  const files = new Map();
  return {
    root,
    files,
    async listPaths() {
      return [...files.keys()].map(path => ({ path, isDirectory: false }));
    },
    async readFile(path) {
      if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
      return files.get(path);
    },
    async writeFile(path, bytes) {
      files.set(path, bytes instanceof Uint8Array ? new Uint8Array(bytes) : encoder.encode(String(bytes)));
    },
    async deleteFile(path) {
      files.delete(path);
    },
  };
}

let engineSeq = 0;

async function createRealWasiGitEngine(t) {
  const workerUrl = new URL('../editor/runtime/git/worker.js', import.meta.url);
  const endpoint = new EventTarget();
  t.mock.method(globalThis, 'fetch', async url => {
    const asset = new URL(url);
    asset.search = '';
    return new Response(await readFile(asset));
  });
  const prevSelf = globalThis.self;
  const prevPost = globalThis.postMessage;
  globalThis.self = endpoint;
  t.after(() => {
    if (prevSelf === undefined) delete globalThis.self;
    else globalThis.self = prevSelf;
    if (prevPost === undefined) delete globalThis.postMessage;
    else globalThis.postMessage = prevPost;
  });
  await import(`${workerUrl.href}?test=cli-${++engineSeq}`);
  let seq = 0;
  return {
    async request(entries, operations, input = null) {
      const id = ++seq;
      const result = new Promise((resolve, reject) => {
        globalThis.postMessage = (message, transfer) => {
          if (message.id !== id) return;
          if (message.error) reject(new Error(message.error));
          else resolve(structuredClone(message, { transfer }));
        };
      });
      endpoint.dispatchEvent(new MessageEvent('message', { data: { id, entries, operations, input } }));
      return result;
    },
  };
}

async function execCli(runner, args, ctx) {
  let out = '';
  let err = '';
  const code = await runner({
    ...ctx,
    args,
    stdout: text => { out += text; },
    stderr: text => { err += text; },
  });
  return { code, out, err };
}

test('browser git CLI runs full local libgit2 workflows in memory', async t => {
  const browserGit = await createRealWasiGitEngine(t);
  const fs = memoryFs('/home/web');
  const repoDir = '/home/web/app';
  const ctx = { cwd: repoDir, root: '/home/web', fs, browserGit };

  const ver = await execCli(runBrowserGitCli, ['--version'], ctx);
  assert.equal(ver.code, 0);
  assert.match(ver.out, /git version/);

  // Init & config
  assert.equal((await execCli(runBrowserGitCli, ['init', '-b', 'main'], ctx)).code, 0);
  assert.equal((await execCli(runBrowserGitCli, ['config', 'user.name', 'Test User'], ctx)).code, 0);
  assert.equal((await execCli(runBrowserGitCli, ['config', 'user.email', 'test@example.invalid'], ctx)).code, 0);
  const cfgName = await execCli(runBrowserGitCli, ['config', 'user.name'], ctx);
  assert.equal(cfgName.out.trim(), 'Test User');

  // Add, status, commit, log, show, ls-files, rev-parse
  await fs.writeFile(`${repoDir}/hello.txt`, 'line 1\nline 2\n');
  const st1 = await execCli(runBrowserGitCli, ['status', '-s'], ctx);
  assert.match(st1.out, /\?\? hello\.txt/);

  assert.equal((await execCli(runBrowserGitCli, ['add', '.'], ctx)).code, 0);
  const st2 = await execCli(runBrowserGitCli, ['status', '-s'], ctx);
  assert.match(st2.out, /A  hello\.txt/);

  const c1 = await execCli(runBrowserGitCli, ['commit', '-m', 'Initial commit'], ctx);
  assert.equal(c1.code, 0, c1.err);
  assert.match(c1.out, /\[main [0-9a-f]{7}\] Initial commit/);

  const ls = await execCli(runBrowserGitCli, ['ls-files'], ctx);
  assert.equal(ls.out.trim(), 'hello.txt');

  const branchName = await execCli(runBrowserGitCli, ['rev-parse', '--abbrev-ref', 'HEAD'], ctx);
  assert.equal(branchName.out.trim(), 'main');

  // Edit, diff, stage, restore --staged, commit -am, blame
  await fs.writeFile(`${repoDir}/hello.txt`, 'line 1\nline 2 edited\n');
  const diff = await execCli(runBrowserGitCli, ['diff'], ctx);
  assert.match(diff.out, /-line 2\n\+line 2 edited/);
  const stat = await execCli(runBrowserGitCli, ['diff', '--stat'], ctx);
  assert.match(stat.out, /hello\.txt/);

  assert.equal((await execCli(runBrowserGitCli, ['add', 'hello.txt'], ctx)).code, 0);
  assert.equal((await execCli(runBrowserGitCli, ['restore', '--staged', 'hello.txt'], ctx)).code, 0);
  const c2 = await execCli(runBrowserGitCli, ['commit', '-am', 'Edit line 2'], ctx);
  assert.equal(c2.code, 0, c2.err);

  const log = await execCli(runBrowserGitCli, ['log', '--oneline'], ctx);
  assert.match(log.out, /Edit line 2[\s\S]*Initial commit/);

  const show = await execCli(runBrowserGitCli, ['show', 'HEAD:hello.txt'], ctx);
  assert.equal(show.out, 'line 1\nline 2 edited\n');

  const blame = await execCli(runBrowserGitCli, ['blame', 'hello.txt'], ctx);
  assert.equal(blame.code, 0, blame.err);
  assert.match(blame.out, /Test User[\s\S]*line 2 edited/);

  // Branching: checkout -b, switch, branch -m, branch -D
  const co = await execCli(runBrowserGitCli, ['checkout', '-b', 'feature'], ctx);
  assert.equal(co.code, 0, co.err);
  await fs.writeFile(`${repoDir}/feat.txt`, 'feature work\n');
  assert.equal((await execCli(runBrowserGitCli, ['add', 'feat.txt'], ctx)).code, 0);
  assert.equal((await execCli(runBrowserGitCli, ['commit', '-m', 'Feature work'], ctx)).code, 0);

  assert.equal((await execCli(runBrowserGitCli, ['switch', 'main'], ctx)).code, 0);
  assert.equal(fs.files.has(`${repoDir}/feat.txt`), false);

  assert.equal((await execCli(runBrowserGitCli, ['branch', '-m', 'feature', 'feat-two'], ctx)).code, 0);
  const brList = await execCli(runBrowserGitCli, ['branch', '-v'], ctx);
  assert.match(brList.out, /\* main/);
  assert.match(brList.out, /feat-two/);
  assert.equal((await execCli(runBrowserGitCli, ['branch', '-D', 'feat-two'], ctx)).code, 0);

  // Stash push, list, pop
  await fs.writeFile(`${repoDir}/hello.txt`, 'stashed content\n');
  assert.equal((await execCli(runBrowserGitCli, ['stash', 'push', '-m', 'Save WIP', 'hello.txt'], ctx)).code, 0);
  assert.equal(decoder.decode(fs.files.get(`${repoDir}/hello.txt`)), 'line 1\nline 2 edited\n');
  const stashList = await execCli(runBrowserGitCli, ['stash', 'list'], ctx);
  assert.match(stashList.out, /stash@\{0\}: On main: Save WIP/);
  assert.equal((await execCli(runBrowserGitCli, ['stash', 'pop'], ctx)).code, 0);
  assert.equal(decoder.decode(fs.files.get(`${repoDir}/hello.txt`)), 'stashed content\n');

  // Reset --hard restores worktree to HEAD
  const reset = await execCli(runBrowserGitCli, ['reset', '--hard', 'HEAD'], ctx);
  assert.equal(reset.code, 0, reset.err);
  assert.equal(decoder.decode(fs.files.get(`${repoDir}/hello.txt`)), 'line 1\nline 2 edited\n');

  // Remotes & tags
  assert.equal((await execCli(runBrowserGitCli, ['remote', 'add', 'origin', 'https://github.com/octocat/app.git'], ctx)).code, 0);
  const remUrl = await execCli(runBrowserGitCli, ['remote', 'get-url', 'origin'], ctx);
  assert.equal(remUrl.out.trim(), 'https://github.com/octocat/app.git');
  assert.equal((await execCli(runBrowserGitCli, ['tag', 'v1.0.0'], ctx)).code, 0);
  assert.equal((await execCli(runBrowserGitCli, ['tag'], ctx)).out.trim(), 'v1.0.0');
  assert.equal((await execCli(runBrowserGitCli, ['tag', '-d', 'v1.0.0'], ctx)).code, 0);
});

test('browser gh CLI handles auth, repos, PRs, issues, releases, runs, gists, search, and api', async t => {
  const browserGit = await createRealWasiGitEngine(t);
  const fs = memoryFs('/home/web');
  const readmeBytes = encoder.encode('# Demo\n');
  const readmeSha = await gitBlobSha(readmeBytes);
  const requests = [];

  const fetcher = async (url, options = {}) => {
    if (url === 'https://raw.githubusercontent.com/octocat/demo/sha-1/README.md') {
      return new Response(readmeBytes);
    }
    const path = url.replace('https://api.github.com', '');
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ method, path, body, accept: options.headers?.Accept });

    if (path === '/user' && method === 'GET') {
      return Response.json({ id: 1, login: 'octocat', name: 'Octo Cat', html_url: 'https://github.com/octocat' });
    }
    if (path.startsWith('/user/repos') && method === 'GET') {
      return Response.json([{ full_name: 'octocat/demo', owner: { login: 'octocat' }, name: 'demo', default_branch: 'main', private: false, description: 'Demo repo', updated_at: '2026-01-02T00:00:00Z', html_url: 'https://github.com/octocat/demo' }]);
    }
    if (path === '/user/repos' && method === 'POST') {
      return Response.json({ full_name: `octocat/${body.name}`, owner: { login: 'octocat' }, name: body.name, default_branch: 'main', private: body.private, html_url: `https://github.com/octocat/${body.name}` });
    }
    if (path === '/repos/octocat/demo' && method === 'GET') {
      return Response.json({ full_name: 'octocat/demo', default_branch: 'main', private: false, description: 'Demo repo', stargazers_count: 12, forks_count: 3, open_issues_count: 1, language: 'JavaScript', html_url: 'https://github.com/octocat/demo' });
    }
    if (path === '/repos/octocat/demo/git/ref/heads/main') return Response.json({ object: { sha: 'sha-1' } });
    if (path === '/repos/octocat/demo/git/commits/sha-1') return Response.json({ tree: { sha: 'tree-1' } });
    if (path === '/repos/octocat/demo/git/trees/tree-1?recursive=1') {
      return Response.json({ truncated: false, tree: [{ path: 'README.md', type: 'blob', sha: readmeSha, size: readmeBytes.length }] });
    }
    if (path === '/repos/octocat/demo/git/blobs' && method === 'POST') return Response.json({ sha: 'blob-2' });
    if (path === '/repos/octocat/demo/git/trees' && method === 'POST') return Response.json({ sha: 'tree-2' });
    if (path === '/repos/octocat/demo/git/commits' && method === 'POST') return Response.json({ sha: 'sha-2' });
    if (path === '/repos/octocat/demo/git/refs/heads/main' && method === 'PATCH') return Response.json({ object: { sha: 'sha-2' } });
    if (path === '/repos/octocat/demo/forks' && method === 'POST') {
      return Response.json({ full_name: 'octocat/demo-fork', owner: { login: 'octocat' }, name: 'demo-fork', default_branch: 'main', html_url: 'https://github.com/octocat/demo-fork' });
    }
    if (path === '/repos/octocat/temp-repo' && method === 'DELETE') return new Response(null, { status: 204 });
    if (path.startsWith('/repos/octocat/demo/pulls?') && method === 'GET') {
      return Response.json([{ number: 5, title: 'Ship CLI', state: 'open', draft: false, head: { ref: 'cli' }, base: { ref: 'main' }, user: { login: 'octocat' }, html_url: 'https://github.com/octocat/demo/pull/5' }]);
    }
    if (path === '/repos/octocat/demo/pulls/5' && method === 'GET' && options.headers?.Accept === 'application/vnd.github.v3.diff') {
      return new Response('diff --git a/README.md b/README.md\n+added\n');
    }
    if (path === '/repos/octocat/demo/pulls/5' && method === 'GET') {
      return Response.json({ number: 5, title: 'Ship CLI', body: 'Adds full CLI', state: 'open', merged: false, draft: false, head: { ref: 'cli', sha: 'head-5', repo: { full_name: 'octocat/demo' } }, base: { ref: 'main' }, user: { login: 'octocat' }, additions: 10, deletions: 2, changed_files: 1, labels: [{ name: 'enhancement' }], html_url: 'https://github.com/octocat/demo/pull/5' });
    }
    if (path === '/repos/octocat/demo/commits/head-5/check-runs?per_page=50') {
      return Response.json({ check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', html_url: 'https://github.com/octocat/demo/runs/1' }] });
    }
    if (path === '/repos/octocat/demo/pulls' && method === 'POST') {
      return Response.json({ number: 6, title: body.title, state: 'open', html_url: 'https://github.com/octocat/demo/pull/6' });
    }
    if (path === '/repos/octocat/demo/pulls/5/merge' && method === 'PUT') return Response.json({ merged: true });
    if (path === '/repos/octocat/demo/pulls/5' && method === 'PATCH') return Response.json({ number: 5, state: body.state });
    if (path.startsWith('/repos/octocat/demo/issues?') && method === 'GET') {
      return Response.json([
        { number: 3, title: 'Bug report', state: 'open', user: { login: 'octocat' }, labels: [{ name: 'bug' }], assignees: [], html_url: 'https://github.com/octocat/demo/issues/3' },
        { number: 5, title: 'PR filtered out', state: 'open', pull_request: {}, user: { login: 'octocat' }, labels: [], assignees: [] },
      ]);
    }
    if (path === '/repos/octocat/demo/issues/3' && method === 'GET') {
      return Response.json({ number: 3, title: 'Bug report', body: 'Details here', state: 'open', user: { login: 'octocat' }, labels: [{ name: 'bug' }], assignees: [], created_at: '2026-01-01T00:00:00Z', html_url: 'https://github.com/octocat/demo/issues/3' });
    }
    if (path === '/repos/octocat/demo/issues/3/comments?per_page=50') {
      return Response.json([{ id: 9, user: { login: 'reviewer' }, body: 'Looks reproducible', created_at: '2026-01-02T00:00:00Z' }]);
    }
    if (path === '/repos/octocat/demo/issues' && method === 'POST') {
      return Response.json({ number: 4, title: body.title, state: 'open', html_url: 'https://github.com/octocat/demo/issues/4' });
    }
    if (path === '/repos/octocat/demo/issues/3/comments' && method === 'POST') {
      return Response.json({ id: 10, html_url: 'https://github.com/octocat/demo/issues/3#issuecomment-10' });
    }
    if (path === '/repos/octocat/demo/issues/3' && method === 'PATCH') return Response.json({ number: 3, state: body.state });
    if (path.startsWith('/repos/octocat/demo/releases?')) {
      return Response.json([{ tag_name: 'v1.0.0', name: 'Release 1.0', draft: false, prerelease: false, published_at: '2026-01-03T00:00:00Z', author: { login: 'octocat' }, html_url: 'https://github.com/octocat/demo/releases/tag/v1.0.0' }]);
    }
    if (path === '/repos/octocat/demo/releases' && method === 'POST') {
      return Response.json({ tag_name: body.tag_name, name: body.name, html_url: `https://github.com/octocat/demo/releases/tag/${body.tag_name}` });
    }
    if (path.startsWith('/repos/octocat/demo/actions/runs?')) {
      return Response.json({ workflow_runs: [{ id: 101, name: 'CI', display_title: 'CI build', status: 'completed', conclusion: 'success', head_branch: 'main', event: 'push' }] });
    }
    if (path.startsWith('/repos/octocat/demo/actions/workflows')) {
      return Response.json({ workflows: [{ id: 201, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] });
    }
    if (path.startsWith('/gists?') && method === 'GET') {
      return Response.json([{ id: 'g1', description: 'Snippet', public: true, files: { 'a.js': {} }, html_url: 'https://gist.github.com/g1' }]);
    }
    if (path === '/gists' && method === 'POST') {
      return Response.json({ id: 'g2', html_url: 'https://gist.github.com/g2' });
    }
    if (path.startsWith('/search/repositories?')) {
      return Response.json({ items: [{ full_name: 'octocat/demo', description: 'Demo repo', stargazers_count: 12, language: 'JavaScript', html_url: 'https://github.com/octocat/demo' }] });
    }
    if (path.startsWith('/search/issues?')) {
      return Response.json({ items: [{ number: 3, title: 'Bug report', state: 'open', repository_url: 'https://api.github.com/repos/octocat/demo', user: { login: 'octocat' }, html_url: 'https://github.com/octocat/demo/issues/3' }] });
    }
    throw new Error(`Unexpected mock request: ${method} ${path}`);
  };

  const github = new GitHubClient({ fetcher, storage: memoryStorage(), session: memoryStorage() });
  const baseCtx = { cwd: '/home/web', root: '/home/web', fs, browserGit, github };

  // Auth login, status, token
  const login = await execCli(runBrowserGhCli, ['auth', 'login', '--token', 'test-token-1234567890'], baseCtx);
  assert.equal(login.code, 0, login.err);
  assert.match(login.out, /Logged in as octocat/);
  assert.match((await execCli(runBrowserGhCli, ['auth', 'status'], baseCtx)).out, /Logged in to github\.com account octocat/);
  assert.equal((await execCli(runBrowserGhCli, ['auth', 'token'], baseCtx)).out.trim(), 'test-token-1234567890');

  // Repo list, create, clone (populates .git), view, fork, delete
  assert.match((await execCli(runBrowserGhCli, ['repo', 'list'], baseCtx)).out, /octocat\/demo/);
  assert.match((await execCli(runBrowserGhCli, ['repo', 'create', 'new-proj', '--private', '-d', 'Test'], baseCtx)).out, /octocat\/new-proj/);
  const cloned = await execCli(runBrowserGhCli, ['repo', 'clone', 'octocat/demo'], baseCtx);
  assert.equal(cloned.code, 0, cloned.err);
  assert.equal(decoder.decode(fs.files.get('/home/web/demo/README.md')), '# Demo\n');

  // Inside /home/web/demo, repo auto-detects from .git/config without -R
  const repoCtx = { ...baseCtx, cwd: '/home/web/demo' };
  assert.match((await execCli(runBrowserGhCli, ['repo', 'view'], repoCtx)).out, /octocat\/demo[\s\S]*Stars: 12/);
  assert.match((await execCli(runBrowserGhCli, ['repo', 'fork'], repoCtx)).out, /octocat\/demo-fork/);
  assert.equal((await execCli(runBrowserGhCli, ['repo', 'delete', 'octocat/temp-repo', '--yes'], repoCtx)).code, 0);

  // Edit and git push from CLI using latest commit message
  await fs.writeFile('/home/web/demo/README.md', '# Demo Updated\n');
  assert.equal((await execCli(runBrowserGitCli, ['commit', '-am', 'Update README from terminal'], repoCtx)).code, 0);
  const pushed = await execCli(runBrowserGitCli, ['push'], repoCtx);
  assert.equal(pushed.code, 0, pushed.err);
  assert.match(pushed.out, /sha-1\.\.sha-2/);
  const commitCall = requests.find(r => r.path === '/repos/octocat/demo/git/commits' && r.method === 'POST');
  assert.equal(commitCall.body.message, 'Update README from terminal');

  // PR commands
  assert.match((await execCli(runBrowserGhCli, ['pr', 'list'], repoCtx)).out, /#5\tShip CLI/);
  assert.match((await execCli(runBrowserGhCli, ['pr', 'view', '5'], repoCtx)).out, /Ship CLI #5/);
  assert.match((await execCli(runBrowserGhCli, ['pr', 'diff', '5'], repoCtx)).out, /\+added/);
  assert.match((await execCli(runBrowserGhCli, ['pr', 'checks', '5'], repoCtx)).out, /✓ test/);
  assert.match((await execCli(runBrowserGhCli, ['pr', 'create', '--title', 'New PR', '--head', 'feat', '--base', 'main'], repoCtx)).out, /pull\/6/);
  assert.equal((await execCli(runBrowserGhCli, ['pr', 'merge', '5', '--squash'], repoCtx)).code, 0);
  assert.equal((await execCli(runBrowserGhCli, ['pr', 'close', '5'], repoCtx)).code, 0);
  assert.equal((await execCli(runBrowserGhCli, ['pr', 'reopen', '5'], repoCtx)).code, 0);

  // Issue commands (PR #5 filtered out of issue list)
  const issueList = await execCli(runBrowserGhCli, ['issue', 'list'], repoCtx);
  assert.match(issueList.out, /#3\tOPEN\tBug report/);
  assert.doesNotMatch(issueList.out, /#5/);
  assert.match((await execCli(runBrowserGhCli, ['issue', 'view', '3', '--comments'], repoCtx)).out, /Looks reproducible/);
  assert.match((await execCli(runBrowserGhCli, ['issue', 'create', '--title', 'New issue', '-l', 'bug'], repoCtx)).out, /issues\/4/);
  assert.match((await execCli(runBrowserGhCli, ['issue', 'comment', '3', '--body', 'Fixed'], repoCtx)).out, /issuecomment-10/);
  assert.equal((await execCli(runBrowserGhCli, ['issue', 'close', '3'], repoCtx)).code, 0);
  assert.equal((await execCli(runBrowserGhCli, ['issue', 'reopen', '3'], repoCtx)).code, 0);

  // Releases, runs, workflows, gists, search, api, logout
  assert.match((await execCli(runBrowserGhCli, ['release', 'list'], repoCtx)).out, /v1\.0\.0/);
  assert.match((await execCli(runBrowserGhCli, ['release', 'create', 'v2.0.0', '-n', 'Notes'], repoCtx)).out, /releases\/tag\/v2\.0\.0/);
  assert.match((await execCli(runBrowserGhCli, ['run', 'list'], repoCtx)).out, /CI build/);
  assert.match((await execCli(runBrowserGhCli, ['workflow', 'list'], repoCtx)).out, /\.github\/workflows\/ci\.yml/);
  assert.match((await execCli(runBrowserGhCli, ['gist', 'list'], repoCtx)).out, /Snippet/);
  assert.match((await execCli(runBrowserGhCli, ['gist', 'create', 'README.md', '--public'], repoCtx)).out, /gist\.github\.com\/g2/);
  assert.match((await execCli(runBrowserGhCli, ['search', 'repos', 'demo'], repoCtx)).out, /octocat\/demo/);
  assert.match((await execCli(runBrowserGhCli, ['search', 'issues', 'bug'], repoCtx)).out, /octocat\/demo#3/);
  const apiRes = await execCli(runBrowserGhCli, ['api', '/repos/{owner}/{repo}'], repoCtx);
  assert.equal(apiRes.code, 0, apiRes.err);
  assert.equal(JSON.parse(apiRes.out).full_name, 'octocat/demo');
  assert.equal((await execCli(runBrowserGhCli, ['auth', 'logout'], repoCtx)).code, 0);
  assert.equal(github.signedIn, false);
});

test('Browser Ark terminal dispatches git and gh commands and preserves shell chaining', { timeout: 10000 }, async t => {
  const cwd = '/home/web/project';
  const files = new Map([[cwd, null]]);
  const project = new BrowserTerminalProject({
    async terminal_project_fs(_root, operation, json) {
      const [path, value] = JSON.parse(json);
      if (operation === 'metadata') {
        if (files.has(path)) return JSON.stringify(files.get(path) === null ? ['d', '0'] : ['f', String(files.get(path).length)]);
        return '[]';
      }
      if (operation === 'list') {
        const result = [];
        for (const [child, content] of files) {
          if (child.startsWith(path + '/') && !child.slice(path.length + 1).includes('/')) {
            result.push(child, content === null ? 'd' : 'f');
          }
        }
        return JSON.stringify(result);
      }
      if (operation === 'read') return JSON.stringify([files.get(path) ?? '']);
      if (operation === 'write') { files.set(path, value); return '[]'; }
      return '[]';
    },
  });

  const prevGitHub = globalThis.zedGitHub;
  globalThis.zedGitHub = {
    client: new GitHubClient({ storage: memoryStorage(), session: memoryStorage() }),
  };
  t.after(() => {
    if (prevGitHub === undefined) delete globalThis.zedGitHub;
    else globalThis.zedGitHub = prevGitHub;
  });

  const worker = new URL('./fixtures/zed-terminal-project-worker.mjs', import.meta.url);
  const shell = new BrowserShellBridge(() => new WorkerHost(worker), project);
  const id = await shell.open({
    cwd,
    command: 'browser-ark-task',
    args: ['-i', '-c', 'git --version && gh --version && gh status'],
    columns: 80,
  });
  t.after(() => shell.close(id));

  let output = '';
  let exitCode = null;
  for (;;) {
    const part = await shell.read(id);
    output += decoder.decode(part.data);
    if (part.ended) {
      exitCode = part.exitCode;
      break;
    }
  }
  assert.equal(exitCode, 0, output);
  assert.match(output, /git version 2\.47\.0/);
  assert.match(output, /gh version 2\.65\.0/);
  assert.match(output, /Not signed in to github\.com/);
});
