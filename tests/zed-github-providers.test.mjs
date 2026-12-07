import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserLma } from '../lma/runtime/client.js';
import { ExternalProviders, validateProviderUrl } from '../lma/runtime/external-providers.js';
import { GitHubClient, bytesToBase64, gitBlobSha, parseRepoSpec } from '../assets/js/zed/github-client.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

test('parseRepoSpec and gitBlobSha match standard Git rules', async () => {
  assert.deepEqual(parseRepoSpec('Hexadecimall/gideoncox.com'), { owner: 'Hexadecimall', repo: 'gideoncox.com' });
  assert.deepEqual(parseRepoSpec('https://github.com/Hexadecimall/Astral.git'), { owner: 'Hexadecimall', repo: 'Astral' });
  assert.throws(() => parseRepoSpec('../evil/repo'));
  assert.throws(() => parseRepoSpec('only-one'));

  // Standard Git SHA-1 for "hello\n" is ce013625030ba8dba906f756967f9e9ca394464a
  const sha = await gitBlobSha(new TextEncoder().encode('hello\n'));
  assert.equal(sha, 'ce013625030ba8dba906f756967f9e9ca394464a');
});

test('GitHubClient signs in, clones, forks, diffs, commits, pushes, and manages PRs', async () => {
  const calls = [];
  const helloBytes = new TextEncoder().encode('hello\n');
  const helloSha = await gitBlobSha(helloBytes);
  const oldBytes = new TextEncoder().encode('remove me\n');
  const oldSha = await gitBlobSha(oldBytes);

  const fetcher = async (url, options = {}) => {
    if (url === 'https://raw.githubusercontent.com/octocat/demo/commit-1/README.md') {
      calls.push({ method: 'GET', path: url, body: null });
      return new Response(helloBytes);
    }
    if (url === 'https://raw.githubusercontent.com/octocat/demo/commit-1/old.txt') {
      calls.push({ method: 'GET', path: url, body: null });
      return new Response(oldBytes);
    }
    const path = url.replace('https://api.github.com', '');
    calls.push({ method: options.method || 'GET', path, body: options.body ? JSON.parse(options.body) : null });
    if (path === '/user') {
      assert.equal(options.headers.Authorization, 'Bearer ghp_testtoken12345');
      return Response.json({ id: 42, login: 'octocat', name: 'Octo Cat', avatar_url: 'https://avatars.githubusercontent.com/u/42' });
    }
    if (path === '/repos/octocat/demo' && (options.method || 'GET') === 'GET') {
      return Response.json({ default_branch: 'main' });
    }
    if (path === '/repos/octocat/demo/git/ref/heads/main') {
      return Response.json({ object: { sha: 'commit-1' } });
    }
    if (path === '/repos/octocat/demo/git/commits/commit-1') {
      return Response.json({ tree: { sha: 'tree-1' } });
    }
    if (path === '/repos/octocat/demo/git/trees/tree-1?recursive=1') {
      return Response.json({
        truncated: false,
        tree: [
          { path: 'README.md', type: 'blob', sha: helloSha, size: helloBytes.length },
          { path: 'old.txt', type: 'blob', sha: oldSha, size: oldBytes.length },
        ],
      });
    }
    if (path === `/repos/octocat/demo/git/blobs/${helloSha}`) {
      return Response.json({ encoding: 'base64', content: bytesToBase64(helloBytes) });
    }
    if (path === `/repos/octocat/demo/git/blobs/${oldSha}`) {
      return Response.json({ encoding: 'base64', content: bytesToBase64(oldBytes) });
    }
    if (path === '/repos/upstream/proj/forks' && options.method === 'POST') {
      return Response.json({ full_name: 'octocat/proj', owner: { login: 'octocat' }, name: 'proj', default_branch: 'main', html_url: 'https://github.com/octocat/proj' });
    }
    if (path === '/repos/octocat/demo/git/blobs' && options.method === 'POST') {
      return Response.json({ sha: `new-blob-${calls.length}` });
    }
    if (path === '/repos/octocat/demo/git/trees' && options.method === 'POST') {
      return Response.json({ sha: 'tree-2' });
    }
    if (path === '/repos/octocat/demo/git/commits' && options.method === 'POST') {
      return Response.json({ sha: 'commit-2' });
    }
    if (path === '/repos/octocat/demo/git/refs' && options.method === 'POST') {
      return Response.json({ ref: 'refs/heads/feat-1', object: { sha: 'commit-2' } });
    }
    if (path === '/repos/octocat/demo/pulls' && options.method === 'POST') {
      return Response.json({ number: 7, title: 'Add feature', state: 'open', html_url: 'https://github.com/octocat/demo/pull/7' });
    }
    if (path === '/repos/octocat/demo/pulls?state=open&per_page=30') {
      return Response.json([{ number: 7, title: 'Add feature', state: 'open', head: { ref: 'feat-1' }, base: { ref: 'main' }, user: { login: 'octocat' }, html_url: 'https://github.com/octocat/demo/pull/7' }]);
    }
    if (path === '/repos/octocat/demo/pulls/7/merge' && options.method === 'PUT') {
      return Response.json({ merged: true });
    }
    if (path === '/repos/octocat/demo/pulls/7' && options.method === 'PATCH') {
      return Response.json({ number: 7, state: JSON.parse(options.body).state });
    }
    throw new Error(`Unexpected request: ${options.method || 'GET'} ${path}`);
  };

  const gh = new GitHubClient({ fetcher, storage: memoryStorage(), session: memoryStorage() });
  const user = await gh.signInWithToken('ghp_testtoken12345');
  assert.equal(user.login, 'octocat');

  // Fork
  const fork = await gh.forkRepo('upstream', 'proj');
  assert.equal(fork.full_name, 'octocat/proj');

  // Clone into simulated Zed browser filesystem
  const vfs = new Map();
  const cloned = await gh.cloneRepo({
    owner: 'octocat',
    repo: 'demo',
    writeFile: async (path, bytes) => vfs.set(path, bytes),
  });
  assert.equal(cloned.count, 2);
  assert.equal(new TextDecoder().decode(vfs.get('/home/web/demo/README.md')), 'hello\n');
  assert.equal(
    calls.filter(c => c.method === 'GET' && c.path.includes('/git/blobs/')).length,
    0,
    'public clone should download files via raw.githubusercontent.com without spending API quota per file',
  );

  // Modify README.md, add new.js, delete old.txt
  vfs.set('/home/web/demo/README.md', new TextEncoder().encode('hello world\n'));
  vfs.set('/home/web/demo/new.js', new TextEncoder().encode('export const x = 1;\n'));
  vfs.delete('/home/web/demo/old.txt');

  const diff = await gh.computeChanges(
    cloned.workspace,
    async () => [...vfs.keys()].map(path => ({ path, isDirectory: false })),
    async path => vfs.get(path),
  );
  assert.deepEqual(diff.modified.map(c => c.path), ['README.md']);
  assert.deepEqual(diff.added.map(c => c.path), ['new.js']);
  assert.deepEqual(diff.deleted.map(c => c.path), ['old.txt']);

  // Commit & push to a new branch
  const pushed = await gh.commitAndPush({
    workspace: cloned.workspace,
    message: 'Update README and add new.js',
    changes: diff.all,
    newBranch: 'feat-1',
  });
  assert.equal(pushed.branch, 'feat-1');
  assert.equal(pushed.commitSha, 'commit-2');
  const treeCall = calls.find(c => c.path === '/repos/octocat/demo/git/trees' && c.method === 'POST');
  assert.equal(treeCall.body.tree.find(e => e.path === 'old.txt').sha, null);

  // Fetch & Pull
  const fetched = await gh.fetchRemote({ owner: 'octocat', repo: 'demo', branch: 'main' });
  assert.equal(fetched.commitSha, 'commit-1');
  const pulled = await gh.pullRepo({
    workspace: pushed.workspace,
    branch: 'main',
    writeFile: async (path, bytes) => vfs.set(path, bytes),
    deleteFile: async path => vfs.delete(path),
  });
  assert.equal(pulled.upToDate, false);
  assert.equal(pulled.workspace.branch, 'main');

  // Pull Requests: create, list, merge, close
  const pr = await gh.createPullRequest({ owner: 'octocat', repo: 'demo', title: 'Add feature', head: 'feat-1', base: 'main' });
  assert.equal(pr.number, 7);
  const openPrs = await gh.listPullRequests('octocat', 'demo', 'open');
  assert.equal(openPrs.length, 1);
  const merged = await gh.mergePullRequest({ owner: 'octocat', repo: 'demo', number: 7 });
  assert.equal(merged.merged, true);
  const closed = await gh.updatePullRequestState({ owner: 'octocat', repo: 'demo', number: 7, state: 'closed' });
  assert.equal(closed.state, 'closed');
});

test('ExternalProviders streams OpenAI and Anthropic (including tool calls) and BrowserLma routes HTTPS providers', async () => {
  assert.throws(() => validateProviderUrl('http://api.openai.com/v1'), /HTTPS/);
  assert.equal(validateProviderUrl('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434/v1');

  const events = [];
  let doneResolve;
  const fetcher = async (url, options = {}) => {
    if (url === 'https://api.anthropic.com/v1/models') {
      assert.equal(options.headers['anthropic-dangerous-direct-browser-access'], 'true');
      return Response.json({ data: [{ id: 'anthropic-sonnet-test' }] });
    }
    if (url === 'https://api.anthropic.com/v1/messages') {
      const sse = [
        'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Checking..."}}',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file"}}',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.rs\\"}"}}',
        'data: {"type":"content_block_stop","index":1}',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}',
        'data: {"type":"message_stop"}',
        '',
      ].join('\n\n');
      return new Response(sse);
    }
    if (url === 'https://api.openai.com/v1/models') {
      return Response.json({ data: [{ id: 'gpt-4.1' }] });
    }
    if (url === 'https://api.openai.com/v1/chat/completions') {
      const sse = [
        'data: {"choices":[{"delta":{"content":"Hi from GPT"}}]}',
        'data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3}}',
        'data: [DONE]',
        '',
      ].join('\n\n');
      return new Response(sse);
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const ext = new ExternalProviders((id, raw) => {
    const parsed = JSON.parse(raw);
    events.push({ id, ...parsed });
    if (parsed.done || parsed.error) doneResolve?.();
  }, fetcher);

  const ant = await ext.connect({ provider: 'anthropic', key: 'sk-ant-test' });
  assert.deepEqual(ant.models, ['anthropic/anthropic-sonnet-test']);

  let wait = new Promise(r => { doneResolve = r; });
  ext.start('req-ant', {
    desktopModel: 'anthropic/anthropic-sonnet-test',
    messages: [{ role: 'user', content: 'Read a.rs' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    maxTokens: 128,
  });
  await wait;
  assert.equal(events.find(e => e.text)?.text, 'Checking...');
  assert.deepEqual(events.find(e => e.toolCall)?.toolCall, { id: 'toolu_1', name: 'read_file', arguments: { path: 'a.rs' } });
  assert.equal(events.find(e => e.done)?.finishReason, 'tool_calls');

  // Test BrowserLma routing to external provider via connect()
  events.length = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = fetcher;
  try {
    const lma = new BrowserLma((id, raw) => {
      const parsed = JSON.parse(raw);
      events.push({ id, ...parsed });
      if (parsed.done || parsed.error) doneResolve?.();
    });
    const models = await lma.manage('connect', { url: 'https://api.openai.com/v1', key: 'sk-test' });
    assert.ok(models.includes('openai/gpt-4.1'));
    wait = new Promise(r => { doneResolve = r; });
    lma.start('req-oa', { desktopModel: 'openai/gpt-4.1', messages: [{ role: 'user', content: 'hi' }], maxTokens: 64 });
    await wait;
    assert.equal(events.find(e => e.text)?.text, 'Hi from GPT');
    assert.equal(events.find(e => e.done)?.completionTokens, 3);
  } finally {
    globalThis.fetch = origFetch;
  }
});
