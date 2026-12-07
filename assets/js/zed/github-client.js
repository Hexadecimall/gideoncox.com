const API = 'https://api.github.com';
const SESSION_TOKEN_KEY = 'zed.github.token.session.v1';
const PERSIST_TOKEN_KEY = 'zed.github.token.persist.v1';
const USER_KEY = 'zed.github.user.v1';
const WORKSPACES_KEY = 'zed.github.workspaces.v1';
const ACTIVE_WORKSPACE_KEY = 'zed.github.active.v1';
const REPO_SEGMENT = /^[A-Za-z0-9._-]+$/;
const MAX_CLONE_FILES = 600;
const MAX_BLOB_BYTES = 2 * 1024 * 1024;

export function parseRepoSpec(input) {
  const raw = String(input ?? '').trim()
    .replace(/^https?:\/\/(?:[^/@\s]+@)?(?:www\.)?github\.com\//i, '')
    .replace(/^ssh:\/\/git@github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = raw.split('/');
  if (parts.length !== 2 || !REPO_SEGMENT.test(parts[0]) || !REPO_SEGMENT.test(parts[1])
      || parts.some(p => p === '.' || p === '..')) {
    throw new Error('Enter a repository as owner/repo or a GitHub URL.');
  }
  return { owner: parts[0], repo: parts[1] };
}

export function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(encoded) {
  const binary = atob(String(encoded ?? '').replace(/\s+/g, ''));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function gitBlobSha(bytes) {
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const combined = new Uint8Array(header.length + bytes.byteLength);
  combined.set(header, 0);
  combined.set(bytes, header.length);
  const digest = await crypto.subtle.digest('SHA-1', combined);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export class GitHubClient {
  constructor({ fetcher = (...args) => globalThis.fetch(...args), storage = globalThis.localStorage, session = globalThis.sessionStorage } = {}) {
    this.fetcher = fetcher;
    this.storage = storage;
    this.session = session;
    this.token = '';
    this.user = null;
    this.restoreSession();
  }

  restoreSession() {
    try {
      this.token = this.session?.getItem(SESSION_TOKEN_KEY) || this.storage?.getItem(PERSIST_TOKEN_KEY) || '';
      const rawUser = this.session?.getItem(USER_KEY) || this.storage?.getItem(USER_KEY);
      this.user = rawUser ? JSON.parse(rawUser) : null;
    } catch {
      this.token = '';
      this.user = null;
    }
  }

  get signedIn() {
    return Boolean(this.token && this.user?.login);
  }

  async api(path, { method = 'GET', body, token = this.token, accept = 'application/vnd.github+json', headers: extraHeaders = {} } = {}) {
    const headers = {
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      ...extraHeaders,
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const url = /^https?:\/\//i.test(path) ? path : API + (path.startsWith('/') ? path : `/${path}`);
    const response = await this.fetcher(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 204) return null;
    const isText = accept !== 'application/vnd.github+json' && !accept.includes('json');
    const data = isText ? await response.text() : await response.json().catch(() => null);
    if (!response.ok) {
      let msg = (typeof data === 'object' && data?.message) || `GitHub returned HTTP ${response.status}.`;
      const detail = typeof data === 'object' && Array.isArray(data?.errors) && data.errors[0]?.message ? ` (${data.errors[0].message})` : '';
      if (response.status === 403 && (response.headers?.get?.('x-ratelimit-remaining') === '0' || /rate limit/i.test(msg))) {
        const resetSec = Number(response.headers?.get?.('x-ratelimit-reset') || 0);
        const resetText = resetSec ? ` Resets at ${new Date(resetSec * 1000).toLocaleTimeString()}.` : '';
        msg = token
          ? `GitHub API rate limit reached.${resetText}`
          : `GitHub unauthenticated API rate limit reached (60 req/hr).${resetText} Sign in with GitHub (GitHub → Sign in with GitHub…) for 5,000 req/hr.`;
      }
      const err = new Error(msg + detail);
      err.status = response.status;
      throw err;
    }
    return data;
  }

  async signInWithToken(token, { remember = false } = {}) {
    const clean = String(token ?? '').trim();
    if (!clean || clean.length < 10 || /\s/.test(clean)) {
      throw new Error('Enter a valid GitHub personal access token.');
    }
    const profile = await this.api('/user', { token: clean });
    if (!profile?.login) throw new Error('Could not verify GitHub user.');
    this.token = clean;
    this.user = {
      id: profile.id,
      login: profile.login,
      name: profile.name || profile.login,
      avatar_url: profile.avatar_url || '',
      html_url: profile.html_url || `https://github.com/${profile.login}`,
    };
    try {
      this.session?.setItem(SESSION_TOKEN_KEY, clean);
      this.session?.setItem(USER_KEY, JSON.stringify(this.user));
      if (remember) {
        this.storage?.setItem(PERSIST_TOKEN_KEY, clean);
        this.storage?.setItem(USER_KEY, JSON.stringify(this.user));
      } else {
        this.storage?.removeItem(PERSIST_TOKEN_KEY);
        this.storage?.removeItem(USER_KEY);
      }
    } catch { /* private mode */ }
    return this.user;
  }

  signOut() {
    this.token = '';
    this.user = null;
    try {
      this.session?.removeItem(SESSION_TOKEN_KEY);
      this.session?.removeItem(USER_KEY);
      this.storage?.removeItem(PERSIST_TOKEN_KEY);
      this.storage?.removeItem(USER_KEY);
    } catch { /* optional */ }
  }

  listWorkspaces() {
    try {
      const raw = this.storage?.getItem(WORKSPACES_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }

  get activeWorkspace() {
    const list = this.listWorkspaces();
    if (!list.length) return null;
    try {
      const root = this.storage?.getItem(ACTIVE_WORKSPACE_KEY);
      if (root) {
        const found = list.find(item => item.root === root);
        if (found) return found;
      }
    } catch { /* optional */ }
    return list[0];
  }

  setActiveWorkspace(root) {
    const clean = String(root ?? '').replace(/\/+$/, '');
    try {
      if (clean) this.storage?.setItem(ACTIVE_WORKSPACE_KEY, clean);
      else this.storage?.removeItem(ACTIVE_WORKSPACE_KEY);
    } catch { /* optional */ }
    return this.listWorkspaces().find(item => item.root === clean) || null;
  }

  saveWorkspace(workspace) {
    const list = this.listWorkspaces().filter(item => item.root !== workspace.root);
    list.unshift(workspace);
    try {
      this.storage?.setItem(WORKSPACES_KEY, JSON.stringify(list.slice(0, 20)));
      if (workspace.root) this.storage?.setItem(ACTIVE_WORKSPACE_KEY, workspace.root);
    } catch { /* optional */ }
    return workspace;
  }

  removeWorkspaceRecord(root) {
    const list = this.listWorkspaces().filter(item => item.root !== root);
    try {
      this.storage?.setItem(WORKSPACES_KEY, JSON.stringify(list));
      if (this.storage?.getItem(ACTIVE_WORKSPACE_KEY) === root) {
        if (list[0]?.root) this.storage.setItem(ACTIVE_WORKSPACE_KEY, list[0].root);
        else this.storage.removeItem(ACTIVE_WORKSPACE_KEY);
      }
    } catch { /* optional */ }
  }

  removeWorkspace(root) {
    this.removeWorkspaceRecord(root);
  }

  async listRepos({ owner = '', limit = 50 } = {}) {
    const perPage = Math.min(100, Math.max(1, Number(limit) || 50));
    let repos;
    if (owner) {
      repos = await this.api(`/users/${encodeURIComponent(owner)}/repos?sort=updated&per_page=${perPage}`);
    } else {
      if (!this.token) throw new Error('Sign in with GitHub first.');
      repos = await this.api(`/user/repos?sort=updated&per_page=${perPage}&affiliation=owner,collaborator,organization_member`);
    }
    return (repos ?? []).map(r => ({
      full_name: r.full_name,
      owner: r.owner?.login,
      repo: r.name,
      default_branch: r.default_branch || 'main',
      private: Boolean(r.private),
      fork: Boolean(r.fork),
      archived: Boolean(r.archived),
      stars: r.stargazers_count ?? 0,
      language: r.language || '',
      updated_at: r.updated_at || '',
      description: r.description || '',
      html_url: r.html_url,
    }));
  }

  async createRepo({ name, description = '', isPrivate = false, autoInit = false, org = '' }) {
    if (!this.token) throw new Error('Sign in with GitHub to create repositories.');
    const cleanName = String(name ?? '').trim();
    if (!cleanName || !REPO_SEGMENT.test(cleanName)) {
      throw new Error('Enter a valid repository name.');
    }
    const endpoint = org ? `/orgs/${encodeURIComponent(org)}/repos` : '/user/repos';
    const created = await this.api(endpoint, {
      method: 'POST',
      body: {
        name: cleanName,
        description: String(description ?? ''),
        private: Boolean(isPrivate),
        auto_init: Boolean(autoInit),
      },
    });
    return {
      full_name: created.full_name,
      owner: created.owner?.login,
      repo: created.name,
      default_branch: created.default_branch || 'main',
      private: Boolean(created.private),
      html_url: created.html_url,
    };
  }

  async deleteRepo(owner, repo) {
    if (!this.token) throw new Error('Sign in with GitHub to delete repositories.');
    await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { method: 'DELETE' });
    return { deleted: true, full_name: `${owner}/${repo}` };
  }

  async getRepo(owner, repo) {
    return this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
  }

  async listBranches(owner, repo) {
    const branches = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=50`);
    return (branches ?? []).map(b => ({ name: b.name, sha: b.commit?.sha }));
  }

  async forkRepo(owner, repo) {
    if (!this.token) throw new Error('Sign in with GitHub to fork repositories.');
    const forked = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/forks`, {
      method: 'POST',
      body: {},
    });
    return {
      full_name: forked.full_name,
      owner: forked.owner?.login,
      repo: forked.name,
      default_branch: forked.default_branch || 'main',
      html_url: forked.html_url,
    };
  }

  async downloadBlob({ owner, repo, commitSha, entry, isPrivate = false }) {
    if (!isPrivate && commitSha) {
      const encodedPath = entry.path.split('/').map(encodeURIComponent).join('/');
      const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(commitSha)}/${encodedPath}`;
      try {
        const res = await this.fetcher(rawUrl, {
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.timeout(30_000),
        });
        if (res.ok) {
          return new Uint8Array(await res.arrayBuffer());
        }
      } catch { /* fall back to GitHub blobs API */ }
    }
    const blob = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${entry.sha}`);
    return blob.encoding === 'base64'
      ? base64ToBytes(blob.content)
      : new TextEncoder().encode(blob.content ?? '');
  }

  async cloneRepo({ owner, repo, branch, root: customRoot = '', writeFile, onProgress = () => {} }) {
    const info = await this.getRepo(owner, repo);
    const isPrivate = Boolean(info.private);
    const targetBranch = branch || info.default_branch || 'main';
    const ref = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(targetBranch)}`);
    const commitSha = ref.object.sha;
    const commit = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${commitSha}`);
    const treeSha = commit.tree.sha;
    const treeResp = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${treeSha}?recursive=1`);
    const blobs = (treeResp.tree ?? []).filter(entry =>
      entry.type === 'blob' && typeof entry.path === 'string' && !entry.path.startsWith('.git/')
      && !entry.path.split('/').some(seg => !seg || seg === '.' || seg === '..')
    );

    const downloadable = blobs.filter(b => (b.size ?? 0) <= MAX_BLOB_BYTES).slice(0, MAX_CLONE_FILES);
    const skipped = blobs.length - downloadable.length;
    const root = (customRoot || `/home/web/${repo}`).replace(/\/+$/, '');
    const files = {};
    let done = 0;

    const queue = [...downloadable];
    const workerCount = Math.min(6, Math.max(1, queue.length));
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (queue.length) {
        const entry = queue.shift();
        const bytes = await this.downloadBlob({ owner, repo, commitSha, entry, isPrivate });
        await writeFile(`${root}/${entry.path}`, bytes);
        files[entry.path] = entry.sha;
        done++;
        onProgress(done, downloadable.length, entry.path);
      }
    }));

    const workspace = this.saveWorkspace({
      owner,
      repo,
      isPrivate,
      branch: targetBranch,
      defaultBranch: info.default_branch || 'main',
      commitSha,
      treeSha,
      root,
      files,
      clonedAt: Date.now(),
    });
    return { workspace, count: done, skipped, truncated: Boolean(treeResp.truncated) };
  }

  async computeChanges(workspace, listPaths, readFile) {
    const entries = await listPaths();
    const prefix = `${workspace.root}/`;
    const currentFiles = new Set();
    const added = [];
    const modified = [];
    const deleted = [];

    for (const entry of entries) {
      if (entry.isDirectory || !entry.path.startsWith(prefix)) continue;
      const rel = entry.path.slice(prefix.length);
      if (!rel || rel.startsWith('.git/')) continue;
      currentFiles.add(rel);
      const bytes = await readFile(entry.path);
      const sha = await gitBlobSha(bytes);
      if (!Object.hasOwn(workspace.files, rel)) {
        added.push({ path: rel, status: 'added', bytes, sha });
      } else if (workspace.files[rel] !== sha) {
        modified.push({ path: rel, status: 'modified', bytes, sha });
      }
    }
    for (const rel of Object.keys(workspace.files)) {
      if (!currentFiles.has(rel)) {
        deleted.push({ path: rel, status: 'deleted' });
      }
    }
    return { added, modified, deleted, all: [...modified, ...added, ...deleted] };
  }

  async commitAndPush({ workspace, message, changes, newBranch = '', force = false }) {
    if (!this.token) throw new Error('Sign in with GitHub to commit and push.');
    const commitMsg = String(message ?? '').trim();
    if (!commitMsg) throw new Error('Enter a commit message.');
    if (!changes?.length) throw new Error('Select at least one change to commit.');

    const ownerEnc = encodeURIComponent(workspace.owner);
    const repoEnc = encodeURIComponent(workspace.repo);
    const treeEntries = [];
    const nextFiles = { ...workspace.files };

    for (const change of changes) {
      if (change.status === 'deleted') {
        treeEntries.push({ path: change.path, mode: '100644', type: 'blob', sha: null });
        delete nextFiles[change.path];
      } else {
        const blob = await this.api(`/repos/${ownerEnc}/${repoEnc}/git/blobs`, {
          method: 'POST',
          body: { content: bytesToBase64(change.bytes), encoding: 'base64' },
        });
        treeEntries.push({ path: change.path, mode: '100644', type: 'blob', sha: blob.sha });
        nextFiles[change.path] = blob.sha;
      }
    }

    const tree = await this.api(`/repos/${ownerEnc}/${repoEnc}/git/trees`, {
      method: 'POST',
      body: { base_tree: workspace.treeSha, tree: treeEntries },
    });
    const commit = await this.api(`/repos/${ownerEnc}/${repoEnc}/git/commits`, {
      method: 'POST',
      body: { message: commitMsg, tree: tree.sha, parents: [workspace.commitSha] },
    });

    const targetBranch = newBranch.trim() || workspace.branch;
    if (newBranch.trim()) {
      await this.api(`/repos/${ownerEnc}/${repoEnc}/git/refs`, {
        method: 'POST',
        body: { ref: `refs/heads/${targetBranch}`, sha: commit.sha },
      });
    } else {
      await this.api(`/repos/${ownerEnc}/${repoEnc}/git/refs/heads/${encodeURIComponent(targetBranch)}`, {
        method: 'PATCH',
        body: { sha: commit.sha, force: Boolean(force) },
      });
    }

    const updated = this.saveWorkspace({
      ...workspace,
      branch: targetBranch,
      commitSha: commit.sha,
      treeSha: tree.sha,
      files: nextFiles,
    });
    return {
      workspace: updated,
      commitSha: commit.sha,
      branch: targetBranch,
      url: `https://github.com/${workspace.owner}/${workspace.repo}/commit/${commit.sha}`,
    };
  }

  async fetchRemote({ owner, repo, branch = '' }) {
    const info = await this.getRepo(owner, repo);
    const targetBranch = branch || info.default_branch || 'main';
    const ref = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(targetBranch)}`);
    return {
      owner,
      repo,
      branch: targetBranch,
      commitSha: ref.object.sha,
      defaultBranch: info.default_branch || 'main',
    };
  }

  async pullRepo({ workspace, branch = '', writeFile, deleteFile = null, onProgress = () => {} }) {
    const owner = workspace.owner;
    const repo = workspace.repo;
    const targetBranch = branch || workspace.branch || workspace.defaultBranch || 'main';
    const ref = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(targetBranch)}`);
    const commitSha = ref.object.sha;
    if (commitSha === workspace.commitSha && targetBranch === workspace.branch) {
      return { workspace, updated: 0, deleted: 0, upToDate: true };
    }
    const commit = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${commitSha}`);
    const treeSha = commit.tree.sha;
    const treeResp = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${treeSha}?recursive=1`);
    const blobs = (treeResp.tree ?? []).filter(entry =>
      entry.type === 'blob' && typeof entry.path === 'string' && !entry.path.startsWith('.git/')
      && !entry.path.split('/').some(seg => !seg || seg === '.' || seg === '..')
    );

    const nextFiles = {};
    const toDownload = [];
    for (const entry of blobs.slice(0, MAX_CLONE_FILES)) {
      if ((entry.size ?? 0) > MAX_BLOB_BYTES) continue;
      nextFiles[entry.path] = entry.sha;
      if (workspace.files?.[entry.path] !== entry.sha) {
        toDownload.push(entry);
      }
    }

    let updated = 0;
    const isPrivate = Boolean(workspace.isPrivate);
    const queue = [...toDownload];
    const workerCount = Math.min(6, Math.max(1, queue.length));
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (queue.length) {
        const entry = queue.shift();
        const bytes = await this.downloadBlob({ owner, repo, commitSha, entry, isPrivate });
        await writeFile(`${workspace.root}/${entry.path}`, bytes);
        updated++;
        onProgress(updated, toDownload.length, entry.path);
      }
    }));

    let deleted = 0;
    if (deleteFile) {
      for (const oldPath of Object.keys(workspace.files ?? {})) {
        if (!Object.hasOwn(nextFiles, oldPath)) {
          await deleteFile(`${workspace.root}/${oldPath}`);
          deleted++;
        }
      }
    }

    const saved = this.saveWorkspace({
      ...workspace,
      branch: targetBranch,
      commitSha,
      treeSha,
      files: nextFiles,
    });
    return { workspace: saved, updated, deleted, upToDate: false };
  }

  async listPullRequests(owner, repo, state = 'open') {
    const prs = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=${encodeURIComponent(state)}&per_page=30`);
    return (prs ?? []).map(pr => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      draft: Boolean(pr.draft),
      head: pr.head?.ref,
      base: pr.base?.ref,
      author: pr.user?.login,
      html_url: pr.html_url,
    }));
  }

  async createPullRequest({ owner, repo, title, head, base, body = '', draft = false }) {
    if (!this.token) throw new Error('Sign in with GitHub to create pull requests.');
    if (!String(title ?? '').trim()) throw new Error('Enter a pull request title.');
    const pr = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`, {
      method: 'POST',
      body: { title: title.trim(), head, base, body: String(body ?? ''), draft: Boolean(draft) },
    });
    return { number: pr.number, title: pr.title, html_url: pr.html_url, state: pr.state };
  }

  async mergePullRequest({ owner, repo, number, method = 'squash' }) {
    if (!this.token) throw new Error('Sign in with GitHub to merge pull requests.');
    return this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/merge`, {
      method: 'PUT',
      body: { merge_method: method },
    });
  }

  async updatePullRequestState({ owner, repo, number, state }) {
    if (!this.token) throw new Error('Sign in with GitHub to update pull requests.');
    return this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`, {
      method: 'PATCH',
      body: { state },
    });
  }

  async getPullRequest(owner, repo, number) {
    const pr = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${encodeURIComponent(number)}`);
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body || '',
      state: pr.state,
      merged: Boolean(pr.merged),
      draft: Boolean(pr.draft),
      mergeable: pr.mergeable,
      head: pr.head?.ref,
      headSha: pr.head?.sha,
      headRepo: pr.head?.repo?.full_name || `${owner}/${repo}`,
      base: pr.base?.ref,
      author: pr.user?.login,
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      changed_files: pr.changed_files ?? 0,
      comments: pr.comments ?? 0,
      labels: (pr.labels ?? []).map(l => l.name),
      created_at: pr.created_at || '',
      updated_at: pr.updated_at || '',
      html_url: pr.html_url,
    };
  }

  async getPullRequestDiff(owner, repo, number) {
    return this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${encodeURIComponent(number)}`, {
      accept: 'application/vnd.github.v3.diff',
    });
  }

  async listPullRequestChecks(owner, repo, ref) {
    const data = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}/check-runs?per_page=50`);
    return (data?.check_runs ?? []).map(run => ({
      name: run.name,
      status: run.status,
      conclusion: run.conclusion || 'pending',
      html_url: run.html_url || '',
    }));
  }

  async commentPullRequest({ owner, repo, number, body }) {
    return this.commentIssue({ owner, repo, number, body });
  }

  async listIssues(owner, repo, { state = 'open', limit = 30, labels = '', assignee = '' } = {}) {
    const params = new URLSearchParams({
      state: String(state || 'open'),
      per_page: String(Math.min(100, Math.max(1, Number(limit) || 30))),
    });
    if (labels) params.set('labels', labels);
    if (assignee) params.set('assignee', assignee);
    const items = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${params}`);
    return (items ?? [])
      .filter(item => !item.pull_request)
      .map(item => ({
        number: item.number,
        title: item.title,
        state: item.state,
        author: item.user?.login,
        labels: (item.labels ?? []).map(l => l.name),
        assignees: (item.assignees ?? []).map(a => a.login),
        comments: item.comments ?? 0,
        created_at: item.created_at || '',
        updated_at: item.updated_at || '',
        html_url: item.html_url,
      }));
  }

  async getIssue(owner, repo, number) {
    const item = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${encodeURIComponent(number)}`);
    return {
      number: item.number,
      title: item.title,
      body: item.body || '',
      state: item.state,
      author: item.user?.login,
      labels: (item.labels ?? []).map(l => l.name),
      assignees: (item.assignees ?? []).map(a => a.login),
      comments: item.comments ?? 0,
      created_at: item.created_at || '',
      updated_at: item.updated_at || '',
      html_url: item.html_url,
    };
  }

  async listIssueComments(owner, repo, number) {
    const comments = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${encodeURIComponent(number)}/comments?per_page=50`);
    return (comments ?? []).map(c => ({
      id: c.id,
      author: c.user?.login || 'unknown',
      body: c.body || '',
      created_at: c.created_at || '',
    }));
  }

  async createIssue({ owner, repo, title, body = '', labels = [], assignees = [] }) {
    if (!this.token) throw new Error('Sign in with GitHub to create issues.');
    if (!String(title ?? '').trim()) throw new Error('Enter an issue title.');
    const payload = { title: title.trim(), body: String(body ?? '') };
    if (labels?.length) payload.labels = labels;
    if (assignees?.length) payload.assignees = assignees;
    const item = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`, {
      method: 'POST',
      body: payload,
    });
    return { number: item.number, title: item.title, state: item.state, html_url: item.html_url };
  }

  async commentIssue({ owner, repo, number, body }) {
    if (!this.token) throw new Error('Sign in with GitHub to post comments.');
    if (!String(body ?? '').trim()) throw new Error('Enter a comment body.');
    const res = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${encodeURIComponent(number)}/comments`, {
      method: 'POST',
      body: { body: String(body) },
    });
    return { id: res.id, html_url: res.html_url };
  }

  async updateIssueState({ owner, repo, number, state }) {
    if (!this.token) throw new Error('Sign in with GitHub to update issues.');
    return this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${encodeURIComponent(number)}`, {
      method: 'PATCH',
      body: { state },
    });
  }

  async listReleases(owner, repo, { limit = 20 } = {}) {
    const perPage = Math.min(100, Math.max(1, Number(limit) || 20));
    const releases = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=${perPage}`);
    return (releases ?? []).map(r => ({
      tag_name: r.tag_name,
      name: r.name || r.tag_name,
      draft: Boolean(r.draft),
      prerelease: Boolean(r.prerelease),
      published_at: r.published_at || r.created_at || '',
      author: r.author?.login || '',
      html_url: r.html_url,
    }));
  }

  async getRelease(owner, repo, tag = 'latest') {
    const suffix = tag === 'latest' ? 'latest' : `tags/${encodeURIComponent(tag)}`;
    const r = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${suffix}`);
    return {
      tag_name: r.tag_name,
      name: r.name || r.tag_name,
      body: r.body || '',
      draft: Boolean(r.draft),
      prerelease: Boolean(r.prerelease),
      published_at: r.published_at || r.created_at || '',
      author: r.author?.login || '',
      assets: (r.assets ?? []).map(a => ({ name: a.name, size: a.size, download_url: a.browser_download_url })),
      html_url: r.html_url,
    };
  }

  async createRelease({ owner, repo, tag, name = '', body = '', draft = false, prerelease = false, target = '' }) {
    if (!this.token) throw new Error('Sign in with GitHub to create releases.');
    if (!String(tag ?? '').trim()) throw new Error('Enter a release tag.');
    const payload = {
      tag_name: tag.trim(),
      name: name.trim() || tag.trim(),
      body: String(body ?? ''),
      draft: Boolean(draft),
      prerelease: Boolean(prerelease),
    };
    if (target) payload.target_commitish = target;
    const r = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`, {
      method: 'POST',
      body: payload,
    });
    return { tag_name: r.tag_name, name: r.name, html_url: r.html_url };
  }

  async listWorkflowRuns(owner, repo, { limit = 20, branch = '', status = '' } = {}) {
    const params = new URLSearchParams({ per_page: String(Math.min(100, Math.max(1, Number(limit) || 20))) });
    if (branch) params.set('branch', branch);
    if (status) params.set('status', status);
    const data = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?${params}`);
    return (data?.workflow_runs ?? []).map(run => ({
      id: run.id,
      name: run.name || run.display_title || 'Workflow',
      display_title: run.display_title || run.name || '',
      status: run.status,
      conclusion: run.conclusion || '',
      branch: run.head_branch || '',
      event: run.event || '',
      created_at: run.created_at || '',
      html_url: run.html_url,
    }));
  }

  async listWorkflows(owner, repo) {
    const data = await this.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows?per_page=50`);
    return (data?.workflows ?? []).map(w => ({
      id: w.id,
      name: w.name,
      path: w.path,
      state: w.state,
    }));
  }

  async listGists({ limit = 20 } = {}) {
    if (!this.token) throw new Error('Sign in with GitHub to list gists.');
    const perPage = Math.min(100, Math.max(1, Number(limit) || 20));
    const gists = await this.api(`/gists?per_page=${perPage}`);
    return (gists ?? []).map(g => ({
      id: g.id,
      description: g.description || '',
      public: Boolean(g.public),
      files: Object.keys(g.files ?? {}),
      updated_at: g.updated_at || '',
      html_url: g.html_url,
    }));
  }

  async createGist({ description = '', isPublic = false, files }) {
    if (!this.token) throw new Error('Sign in with GitHub to create gists.');
    if (!files || !Object.keys(files).length) throw new Error('Provide at least one file for the gist.');
    const g = await this.api('/gists', {
      method: 'POST',
      body: { description: String(description ?? ''), public: Boolean(isPublic), files },
    });
    return { id: g.id, html_url: g.html_url };
  }

  async searchRepos(query, { limit = 20 } = {}) {
    const params = new URLSearchParams({ q: String(query ?? ''), per_page: String(Math.min(50, Math.max(1, Number(limit) || 20))) });
    const data = await this.api(`/search/repositories?${params}`);
    return (data?.items ?? []).map(r => ({
      full_name: r.full_name,
      description: r.description || '',
      stars: r.stargazers_count ?? 0,
      language: r.language || '',
      html_url: r.html_url,
    }));
  }

  async searchIssues(query, { limit = 20 } = {}) {
    const params = new URLSearchParams({ q: String(query ?? ''), per_page: String(Math.min(50, Math.max(1, Number(limit) || 20))) });
    const data = await this.api(`/search/issues?${params}`);
    return (data?.items ?? []).map(item => ({
      number: item.number,
      title: item.title,
      state: item.state,
      isPr: Boolean(item.pull_request),
      repo: (item.repository_url || '').replace(/^https:\/\/api\.github\.com\/repos\//, ''),
      author: item.user?.login || '',
      html_url: item.html_url,
    }));
  }

  async rawApi(endpoint, { method = 'GET', body, headers = {} } = {}) {
    const clean = String(endpoint ?? '').trim();
    if (!clean) throw new Error('Specify a GitHub API endpoint (for example, /user or repos/owner/repo).');
    if (/^https?:\/\//i.test(clean) && !clean.startsWith(API + '/')) {
      throw new Error('gh api only accepts paths on https://api.github.com.');
    }
    return this.api(clean, { method: method.toUpperCase(), body, headers });
  }
}
