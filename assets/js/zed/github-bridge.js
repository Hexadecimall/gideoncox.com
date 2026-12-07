import { GitHubClient, parseRepoSpec } from './github-client.js?v=gh-native-1';
import { consumeGitHubHashFragment } from './browser-auth.js?v=zed-oauth-1';

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (k in node && k !== 'list' && k !== 'type') node[k] = v;
    else node.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

async function deleteBrowserPath(path) {
  const db = globalThis.zedDatabase;
  if (!db) return;
  if (typeof db.deleteFile === 'function') {
    await db.deleteFile(path);
    return;
  }
  try {
    const req = indexedDB.open('zed-browser-fs');
    const idb = await new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const stores = [...idb.objectStoreNames];
    if (stores.length) {
      const tx = idb.transaction(stores[0], 'readwrite');
      tx.objectStore(stores[0]).delete(path);
      await new Promise(resolve => { tx.oncomplete = resolve; tx.onerror = resolve; });
    }
    idb.close();
  } catch { /* ignore */ }
}

/**
 * Installs the browser GitHub bridge (globalThis.zedGitHub) invoked by Zed's
 * native title bar, application menus, and Git panel. Renders zero top-bar chrome.
 */
export function installGitHubBridge(zed) {
  const github = new GitHubClient();

  function notify(message) {
    try {
      if (typeof zed?.show_database_notice === 'function') {
        zed.show_database_notice(String(message));
      }
    } catch { /* ignore before workspace ready */ }
  }

  function syncAuthToZed() {
    try {
      if (typeof zed?.set_github_auth === 'function') {
        const user = github.user;
        zed.set_github_auth(user?.login ?? null, user?.avatar_url ?? null);
      }
    } catch { /* workspace may still be booting */ }
  }

  function currentUserJson() {
    if (!github.signedIn || !github.user) return '';
    return JSON.stringify({
      login: github.user.login,
      name: github.user.name || '',
      avatar_url: github.user.avatar_url || '',
    });
  }

  function showDialog(titleText, build) {
    document.querySelectorAll('dialog.zed-tool-dialog').forEach(d => d.remove());
    const dialog = el('dialog', { class: 'browser-file-dialog zed-tool-dialog' });
    const head = el('div', { class: 'zed-dialog-head' },
      el('h2', { text: titleText }),
      el('button', { type: 'button', class: 'zed-dialog-close', 'aria-label': 'Close', onclick: () => dialog.close() }, '×'));
    const body = el('div', { class: 'zed-dialog-body' });
    dialog.append(head, body);
    dialog.addEventListener('close', () => dialog.remove());
    build(body, dialog);
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
  }

  async function listPaths() {
    return JSON.parse(await zed.list_browser_paths());
  }

  async function readFile(path) {
    return new Uint8Array(await zed.read_browser_file(path));
  }

  async function writeFile(path, bytes) {
    await zed.write_browser_file(path, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  }

  async function openFirstRepoFile(root) {
    const entries = await listPaths();
    const files = entries
      .filter(e => !e.isDirectory && e.path.startsWith(`${root}/`) && !e.path.includes('/.git/'))
      .map(e => e.path)
      .sort((a, b) => a.localeCompare(b));
    const readme = files.find(p => /readme/i.test(p.split('/').pop() || ''));
    const target = readme || files[0];
    if (target) await zed.open_file(target);
  }

  async function initLocalGitMetadata(workspace) {
    const git = globalThis.zedBrowserGit;
    if (!git || typeof git.request !== 'function') return;
    try {
      const entries = await listPaths();
      const prefix = `${workspace.root}/`;
      const snapshot = [];
      for (const entry of entries) {
        if (entry.isDirectory || !entry.path.startsWith(prefix)) continue;
        const rel = entry.path.slice(prefix.length);
        if (!rel || rel.startsWith('.git/')) continue;
        snapshot.push([rel, await readFile(entry.path)]);
      }
      const authorName = github.user?.name || github.user?.login || 'Zed User';
      const authorEmail = github.user?.email || (github.user?.login ? `${github.user.login}@users.noreply.github.com` : 'user@localhost');
      const ops = [
        ['init', workspace.branch || workspace.defaultBranch || 'main'],
        ['remote-add', 'origin', `https://github.com/${workspace.owner}/${workspace.repo}.git`],
        ...snapshot.map(([rel]) => ['stage', rel]),
        ['commit', authorName, authorEmail, `Cloned ${workspace.owner}/${workspace.repo}@${workspace.commitSha.slice(0, 7)}`],
      ];
      const reply = await git.request(snapshot, ops, null);
      if (reply?.metadata) {
        for (const [rel, bytes] of reply.metadata) {
          if (bytes) await writeFile(`${workspace.root}/${rel}`, bytes);
        }
      }
    } catch (error) {
      console.warn('Could not initialize local browser git metadata after clone.', error);
    }
  }

  function findWorkspaceFor(root, remoteUrl) {
    const all = github.listWorkspaces();
    if (root) {
      const normalized = root.replace(/\/+$/, '');
      const exact = all.find(w => w.root === normalized);
      if (exact) return exact;
    }
    if (remoteUrl) {
      try {
        const parsed = parseRepoSpec(remoteUrl);
        const byRemote = all.find(w => w.owner.toLowerCase() === parsed.owner.toLowerCase() && w.repo.toLowerCase() === parsed.repo.toLowerCase());
        if (byRemote) return byRemote;
      } catch { /* ignore */ }
    }
    return github.activeWorkspace;
  }

  function signOut() {
    github.signOut();
    syncAuthToZed();
    notify('Signed out of GitHub.');
  }

  function openSignInDialog() {
    showDialog('Sign in with GitHub', (body, dialog) => {
      const err = el('p', { class: 'dialog-error', role: 'status' });

      if (github.signedIn) {
        const profile = el('div', { class: 'zed-gh-profile' },
          github.user.avatar_url
            ? el('img', { src: github.user.avatar_url, alt: '', class: 'zed-gh-avatar-lg', referrerpolicy: 'no-referrer', crossorigin: 'anonymous' })
            : null,
          el('div', {},
            el('strong', { text: github.user.name || github.user.login }),
            el('div', { class: 'zed-muted', text: `@${github.user.login}` }),
          ));
        const actions = el('div', { class: 'dialog-actions' },
          el('button', {
            type: 'button',
            onclick: () => {
              signOut();
              dialog.close();
            },
          }, 'Sign out'),
          el('button', { type: 'button', onclick: () => dialog.close() }, 'Done'),
        );
        body.append(profile, el('p', { class: 'zed-muted', text: 'Your GitHub token stays in this browser and powers Clone, Fork, Push, Pull, Fetch, and Pull Requests.' }), err, actions);
        return;
      }

      const oauthUrl = globalThis.zedBrowserAuth?.githubOAuthAvailable?.()
        ? globalThis.zedBrowserAuth.githubOAuthStartUrl()
        : '';
      const oauthSection = oauthUrl
        ? el('div', { class: 'zed-gh-profile' },
          el('div', { style: 'flex:1' },
            el('strong', { text: 'Sign in with GitHub OAuth' }),
            el('div', { class: 'zed-muted', text: 'Uses your Cloudflare Worker OAuth app — no manual token needed.' })),
          el('button', {
            type: 'button',
            class: 'zed-btn-primary',
            onclick: () => { location.assign(oauthUrl); },
          }, 'Continue with GitHub'))
        : null;

      const intro = el('p', { class: 'zed-muted' },
        oauthUrl ? 'Or paste a GitHub Personal Access Token (' : 'Paste a GitHub Personal Access Token (classic ',
        el('code', { text: 'repo' }), ' or fine-grained Contents + Pull Requests). ',
        el('a', { href: 'https://github.com/settings/tokens/new?description=gideoncox.com+Zed&scopes=repo,read:user', target: '_blank', rel: 'noopener noreferrer' }, 'Create token on GitHub ↗'));
      const tokenInput = el('input', { type: 'password', autocomplete: 'off', placeholder: 'ghp_... or github_pat_...' });
      const signInBtn = el('button', { type: 'submit', class: oauthUrl ? '' : 'zed-btn-primary' }, 'Sign in with Token');
      const form = el('form', {
        onsubmit: async event => {
          event.preventDefault();
          err.textContent = '';
          signInBtn.disabled = true;
          try {
            const user = await github.signInWithToken(tokenInput.value);
            syncAuthToZed();
            try {
              const { siteAccount } = await import('../account-sync.mjs?v=account-1');
              if (siteAccount?.client && !siteAccount.authenticated) {
                await siteAccount.client.loginWithGitHubToken(tokenInput.value).catch(() => {});
              }
            } catch { /* site account server may be off on static Pages */ }
            notify(`Signed in to GitHub as @${user.login}.`);
            dialog.close();
          } catch (e) {
            err.textContent = e?.message || 'GitHub sign-in failed.';
          } finally {
            signInBtn.disabled = false;
          }
        },
      },
      oauthSection,
      intro,
      el('label', {}, 'GitHub Personal Access Token', tokenInput),
      err,
      el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        signInBtn));
      body.append(form);
      queueMicrotask(() => tokenInput.focus());
    });
  }

  function openCloneDialog(prefill = '') {
    showDialog('Clone GitHub Repository', (body, dialog) => {
      const err = el('p', { class: 'dialog-error', role: 'status' });
      const status = el('p', { class: 'zed-muted' });
      const repoInput = el('input', { type: 'text', placeholder: 'owner/repo or https://github.com/owner/repo', value: prefill });
      const branchInput = el('input', { type: 'text', placeholder: 'Default branch (leave empty for default)' });
      const pickerWrap = el('div');

      if (github.signedIn) {
        const select = el('select', { 'aria-label': 'Your GitHub repositories' }, el('option', { value: '' }, 'Loading your repositories…'));
        select.addEventListener('change', () => {
          if (select.value) repoInput.value = select.value;
        });
        pickerWrap.append(el('label', {}, 'Your repositories', select));
        github.listRepos().then(repos => {
          select.replaceChildren(el('option', { value: '' }, '— Select one of your repositories —'));
          for (const r of repos) {
            select.append(el('option', { value: r.full_name }, `${r.full_name}${r.private ? ' (private)' : ''}`));
          }
        }).catch(() => { select.replaceChildren(el('option', { value: '' }, 'Could not list repositories')); });
      } else {
        status.textContent = 'Public repositories can be cloned without signing in. Sign in with GitHub for private repos, pushing, and PRs.';
      }

      const cloneBtn = el('button', { type: 'submit', class: 'zed-btn-primary' }, 'Clone into Workspace');
      const form = el('form', {
        onsubmit: async event => {
          event.preventDefault();
          err.textContent = '';
          cloneBtn.disabled = true;
          try {
            const { owner, repo } = parseRepoSpec(repoInput.value);
            status.textContent = `Fetching ${owner}/${repo}…`;
            const res = await github.cloneRepo({
              owner,
              repo,
              branch: branchInput.value.trim(),
              writeFile,
              onProgress: (done, total, path) => {
                status.textContent = `Cloning ${done}/${total}: ${path}`;
              },
            });
            status.textContent = 'Initializing local Git repository…';
            await initLocalGitMetadata(res.workspace);
            await openFirstRepoFile(res.workspace.root);
            const extra = res.skipped ? ` (${res.skipped} large/extra files skipped)` : '';
            notify(`Cloned ${owner}/${repo} (${res.count} files) into ${res.workspace.root}${extra}.`);
            dialog.close();
          } catch (e) {
            err.textContent = e?.message || 'Clone failed.';
          } finally {
            cloneBtn.disabled = false;
          }
        },
      },
      pickerWrap,
      el('label', {}, 'Repository (owner/repo or URL)', repoInput),
      el('label', {}, 'Branch (optional)', branchInput),
      status,
      err,
      el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        cloneBtn));
      body.append(form);
      queueMicrotask(() => repoInput.focus());
    });
  }

  function openForkDialog() {
    if (!github.signedIn) {
      openSignInDialog();
      return;
    }
    showDialog('Fork GitHub Repository', (body, dialog) => {
      const err = el('p', { class: 'dialog-error', role: 'status' });
      const status = el('p', { class: 'zed-muted' });
      const active = github.activeWorkspace;
      const repoInput = el('input', { type: 'text', placeholder: 'owner/repo or https://github.com/owner/repo', value: active ? `${active.owner}/${active.repo}` : '' });
      const cloneCheck = el('input', { type: 'checkbox', checked: true });
      const forkBtn = el('button', { type: 'submit', class: 'zed-btn-primary' }, 'Fork Repository');

      const form = el('form', {
        onsubmit: async event => {
          event.preventDefault();
          err.textContent = '';
          forkBtn.disabled = true;
          try {
            const { owner, repo } = parseRepoSpec(repoInput.value);
            status.textContent = `Forking ${owner}/${repo} to @${github.user.login}…`;
            const forked = await github.forkRepo(owner, repo);
            notify(`Forked to ${forked.full_name}.`);
            if (cloneCheck.checked) {
              dialog.close();
              openCloneDialog(forked.full_name);
              return;
            }
            dialog.close();
          } catch (e) {
            err.textContent = e?.message || 'Fork failed.';
          } finally {
            forkBtn.disabled = false;
          }
        },
      },
      el('label', {}, 'Source repository', repoInput),
      el('label', { class: 'zed-check' }, cloneCheck, 'Clone fork into workspace after creating'),
      status,
      err,
      el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        forkBtn));
      body.append(form);
      queueMicrotask(() => repoInput.focus());
    });
  }

  function openCommitPushDialog() {
    if (!github.signedIn) {
      openSignInDialog();
      return;
    }
    const workspaces = github.listWorkspaces();
    if (!workspaces.length) {
      openCloneDialog();
      return;
    }
    showDialog('Commit & Push to GitHub', (body, dialog) => {
      const err = el('p', { class: 'dialog-error', role: 'status' });
      const status = el('p', { class: 'zed-muted', text: 'Scanning workspace changes…' });
      const wsSelect = el('select', { 'aria-label': 'Cloned repository' });
      for (const ws of workspaces) {
        wsSelect.append(el('option', { value: ws.root, selected: ws.root === github.activeWorkspace?.root }, `${ws.owner}/${ws.repo} (${ws.branch})`));
      }
      const changeList = el('div', { class: 'zed-change-list' });
      const msgInput = el('textarea', { rows: 3, placeholder: 'Commit message…' });
      const newBranchInput = el('input', { type: 'text', placeholder: 'Optional new branch name (leave empty to push to current branch)' });
      const pushBtn = el('button', { type: 'submit', class: 'zed-btn-primary', disabled: true }, 'Commit & Push');
      let currentChanges = [];
      const selectedPaths = new Set();

      async function scan() {
        err.textContent = '';
        changeList.replaceChildren();
        status.textContent = 'Scanning workspace changes…';
        pushBtn.disabled = true;
        const ws = workspaces.find(w => w.root === wsSelect.value) || workspaces[0];
        github.setActiveWorkspace(ws.root);
        try {
          const diff = await github.computeChanges(ws, listPaths, readFile);
          currentChanges = diff.all;
          selectedPaths.clear();
          if (!currentChanges.length) {
            status.textContent = `No uncommitted changes in ${ws.owner}/${ws.repo} (${ws.branch}).`;
            return;
          }
          status.textContent = `${diff.modified.length} modified, ${diff.added.length} added, ${diff.deleted.length} deleted`;
          for (const item of currentChanges) {
            selectedPaths.add(item.path);
            const box = el('input', { type: 'checkbox', checked: true });
            box.addEventListener('change', () => {
              if (box.checked) selectedPaths.add(item.path);
              else selectedPaths.delete(item.path);
              pushBtn.disabled = selectedPaths.size === 0;
            });
            const badge = item.status === 'added' ? 'A' : item.status === 'deleted' ? 'D' : 'M';
            changeList.append(el('label', { class: 'zed-check zed-change-row' },
              box,
              el('span', { class: `zed-badge zed-badge-${item.status}`, text: badge }),
              el('code', { text: item.path })));
          }
          pushBtn.disabled = false;
        } catch (e) {
          err.textContent = e?.message || 'Could not compute changes.';
        }
      }

      wsSelect.addEventListener('change', () => { void scan(); });

      const form = el('form', {
        onsubmit: async event => {
          event.preventDefault();
          err.textContent = '';
          const ws = workspaces.find(w => w.root === wsSelect.value) || workspaces[0];
          const chosen = currentChanges.filter(c => selectedPaths.has(c.path));
          pushBtn.disabled = true;
          status.textContent = 'Creating blobs, tree, commit, and pushing ref…';
          try {
            const res = await github.commitAndPush({
              workspace: ws,
              message: msgInput.value,
              changes: chosen,
              newBranch: newBranchInput.value.trim(),
            });
            notify(`Pushed ${res.commitSha.slice(0, 7)} to ${ws.owner}/${ws.repo}@${res.branch}.`);
            dialog.close();
          } catch (e) {
            err.textContent = e?.message || 'Commit & push failed.';
            pushBtn.disabled = false;
          }
        },
      },
      el('label', {}, 'Repository', wsSelect),
      status,
      changeList,
      el('label', {}, 'Commit message', msgInput),
      el('label', {}, 'New branch (optional)', newBranchInput),
      err,
      el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        pushBtn));
      body.append(form);
      void scan();
    });
  }

  function openPullRequestsDialog(repoHint = '', openCreate = false) {
    showDialog('GitHub Pull Requests', (body, dialog) => {
      const err = el('p', { class: 'dialog-error', role: 'status' });
      const active = github.activeWorkspace;
      const defaultSpec = repoHint || (active ? `${active.owner}/${active.repo}` : '');
      const repoInput = el('input', { type: 'text', placeholder: 'owner/repo', value: defaultSpec });
      const stateSelect = el('select', { 'aria-label': 'PR state' },
        el('option', { value: 'open' }, 'Open'),
        el('option', { value: 'closed' }, 'Closed'),
        el('option', { value: 'all' }, 'All'));
      const loadBtn = el('button', { type: 'button' }, 'Load PRs');
      const list = el('div', { class: 'zed-pr-list' });

      async function loadPrs() {
        err.textContent = '';
        list.replaceChildren(el('p', { class: 'zed-muted', text: 'Loading pull requests…' }));
        try {
          const { owner, repo } = parseRepoSpec(repoInput.value);
          const prs = await github.listPullRequests(owner, repo, stateSelect.value);
          list.replaceChildren();
          if (!prs.length) {
            list.append(el('p', { class: 'zed-muted', text: `No ${stateSelect.value} pull requests in ${owner}/${repo}.` }));
            return;
          }
          for (const pr of prs) {
            const rowActions = el('div', { class: 'zed-pr-actions' });
            if (github.signedIn && pr.state === 'open') {
              rowActions.append(
                el('button', {
                  type: 'button',
                  onclick: async () => {
                    err.textContent = '';
                    try {
                      await github.mergePullRequest({ owner, repo, number: pr.number });
                      notify(`Merged PR #${pr.number} in ${owner}/${repo}.`);
                      await loadPrs();
                    } catch (e) { err.textContent = e?.message || 'Merge failed.'; }
                  },
                }, 'Merge'),
                el('button', {
                  type: 'button',
                  onclick: async () => {
                    err.textContent = '';
                    try {
                      await github.updatePullRequestState({ owner, repo, number: pr.number, state: 'closed' });
                      notify(`Closed PR #${pr.number}.`);
                      await loadPrs();
                    } catch (e) { err.textContent = e?.message || 'Close failed.'; }
                  },
                }, 'Close'),
              );
            } else if (github.signedIn && pr.state === 'closed') {
              rowActions.append(
                el('button', {
                  type: 'button',
                  onclick: async () => {
                    err.textContent = '';
                    try {
                      await github.updatePullRequestState({ owner, repo, number: pr.number, state: 'open' });
                      notify(`Reopened PR #${pr.number}.`);
                      await loadPrs();
                    } catch (e) { err.textContent = e?.message || 'Reopen failed.'; }
                  },
                }, 'Reopen'),
              );
            }
            list.append(el('div', { class: 'zed-pr-item' },
              el('div', { class: 'zed-pr-info' },
                el('a', { href: pr.html_url, target: '_blank', rel: 'noopener noreferrer', text: `#${pr.number} ${pr.title}` }),
                el('div', { class: 'zed-muted', text: `${pr.head} → ${pr.base} · @${pr.author} · ${pr.state}${pr.draft ? ' (draft)' : ''}` })),
              rowActions));
          }
        } catch (e) {
          list.replaceChildren();
          err.textContent = e?.message || 'Could not load pull requests.';
        }
      }

      loadBtn.addEventListener('click', () => { void loadPrs(); });
      stateSelect.addEventListener('change', () => { if (repoInput.value.trim()) void loadPrs(); });

      const prTitle = el('input', { type: 'text', placeholder: 'Pull request title' });
      const prHead = el('input', { type: 'text', placeholder: 'head branch (or user:branch)', value: active?.branch || '' });
      const prBase = el('input', { type: 'text', placeholder: 'base branch', value: active?.defaultBranch || 'main' });
      const prBody = el('textarea', { rows: 3, placeholder: 'Description (optional)' });
      const createBtn = el('button', { type: 'submit', class: 'zed-btn-primary' }, 'Create Pull Request');
      const createDetails = el('details', { class: 'zed-pr-create', open: openCreate || undefined },
        el('summary', { text: 'Create new pull request' }),
        el('form', {
          onsubmit: async event => {
            event.preventDefault();
            err.textContent = '';
            createBtn.disabled = true;
            try {
              const { owner, repo } = parseRepoSpec(repoInput.value);
              const pr = await github.createPullRequest({
                owner,
                repo,
                title: prTitle.value,
                head: prHead.value,
                base: prBase.value,
                body: prBody.value,
              });
              notify(`Created PR #${pr.number} in ${owner}/${repo}.`);
              prTitle.value = '';
              prBody.value = '';
              await loadPrs();
            } catch (e) {
              err.textContent = e?.message || 'Could not create PR.';
            } finally {
              createBtn.disabled = false;
            }
          },
        },
        el('label', {}, 'Title', prTitle),
        el('div', { class: 'zed-inline-row' },
          el('label', {}, 'Head branch', prHead),
          el('label', {}, 'Base branch', prBase)),
        el('label', {}, 'Description', prBody),
        el('div', { class: 'dialog-actions' }, createBtn)));

      body.append(
        el('div', { class: 'zed-inline-row' },
          el('label', {}, 'Repository', repoInput),
          el('label', {}, 'State', stateSelect),
          loadBtn),
        list,
        createDetails,
        err,
        el('div', { class: 'dialog-actions' },
          el('button', { type: 'button', onclick: () => dialog.close() }, 'Close')));
      if (repoInput.value.trim()) void loadPrs();
    });
  }

  function openCloseRepoDialog() {
    const workspaces = github.listWorkspaces();
    if (!workspaces.length) {
      notify('No cloned GitHub repositories to close.');
      return;
    }
    showDialog('Close Cloned Repository', (body, dialog) => {
      const wsSelect = el('select', { 'aria-label': 'Cloned repository' });
      for (const ws of workspaces) {
        wsSelect.append(el('option', { value: ws.root, selected: ws.root === github.activeWorkspace?.root }, `${ws.owner}/${ws.repo} (${ws.root})`));
      }
      const deleteFiles = el('input', { type: 'checkbox', checked: true });
      const closeBtn = el('button', { type: 'submit', class: 'zed-btn-primary' }, 'Close Repository');
      const form = el('form', {
        onsubmit: async event => {
          event.preventDefault();
          const ws = workspaces.find(w => w.root === wsSelect.value) || workspaces[0];
          closeBtn.disabled = true;
          try {
            if (deleteFiles.checked) {
              const entries = await listPaths();
              const prefix = `${ws.root}/`;
              for (const entry of entries) {
                if (!entry.isDirectory && entry.path.startsWith(prefix)) {
                  await deleteBrowserPath(entry.path);
                }
              }
            }
            github.removeWorkspace(ws.root);
            notify(`Closed ${ws.owner}/${ws.repo}.`);
            dialog.close();
          } finally {
            closeBtn.disabled = false;
          }
        },
      },
      el('label', {}, 'Repository to close', wsSelect),
      el('label', { class: 'zed-check' }, deleteFiles, 'Also remove cloned files from browser storage'),
      el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        closeBtn));
      body.append(form);
    });
  }

  async function pushFromZed(root, remoteUrl, branchName, remoteBranchName, force) {
    if (!github.signedIn) {
      openSignInDialog();
      throw new Error('Sign in with GitHub to push.');
    }
    let ws = findWorkspaceFor(root, remoteUrl);
    if (!ws && remoteUrl) {
      const { owner, repo } = parseRepoSpec(remoteUrl);
      const refInfo = await github.fetchRemote({ owner, repo, branch: remoteBranchName || branchName });
      const commit = await github.api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${refInfo.commitSha}`);
      ws = github.saveWorkspace({
        owner,
        repo,
        branch: refInfo.branch,
        defaultBranch: refInfo.defaultBranch,
        commitSha: refInfo.commitSha,
        treeSha: commit.tree.sha,
        root: root.replace(/\/+$/, ''),
        files: {},
        clonedAt: Date.now(),
      });
    }
    if (!ws) {
      throw new Error('No GitHub remote found for this repository. Clone a repository or add a GitHub origin remote first.');
    }
    const diff = await github.computeChanges(ws, listPaths, readFile);
    if (!diff.all.length) {
      return { stdout: `Everything up-to-date (${ws.owner}/${ws.repo}@${ws.branch})`, stderr: '' };
    }
    const targetBranch = (remoteBranchName || branchName || ws.branch).replace(/^refs\/heads\//, '');
    const isNewBranch = targetBranch !== ws.branch;
    const result = await github.commitAndPush({
      workspace: ws,
      message: `Push ${diff.all.length} file${diff.all.length === 1 ? '' : 's'} from Zed`,
      changes: diff.all,
      newBranch: isNewBranch ? targetBranch : '',
      force: Boolean(force),
    });
    return {
      stdout: `Pushed ${result.commitSha.slice(0, 7)} to ${ws.owner}/${ws.repo}@${result.branch}`,
      stderr: '',
    };
  }

  async function pullFromZed(root, remoteUrl, branchName) {
    const ws = findWorkspaceFor(root, remoteUrl);
    if (!ws) {
      throw new Error('No cloned GitHub repository found for this folder. Clone it from the GitHub menu first.');
    }
    const result = await github.pullRepo({
      workspace: ws,
      branch: (branchName || ws.branch || '').replace(/^refs\/heads\//, ''),
      writeFile,
      deleteFile: deleteBrowserPath,
    });
    if (result.upToDate) {
      return { stdout: `Already up to date (${ws.owner}/${ws.repo}@${ws.branch})`, stderr: '' };
    }
    return {
      stdout: `Pulled ${result.updated} updated, ${result.deleted} deleted from ${ws.owner}/${ws.repo}@${result.workspace.branch}`,
      stderr: '',
    };
  }

  async function fetchFromZed(root, remoteUrl) {
    const ws = findWorkspaceFor(root, remoteUrl);
    let owner, repo, branch;
    if (ws) {
      ({ owner, repo, branch } = ws);
    } else if (remoteUrl) {
      ({ owner, repo } = parseRepoSpec(remoteUrl));
      branch = '';
    } else {
      throw new Error('No GitHub remote configured for this repository.');
    }
    const info = await github.fetchRemote({ owner, repo, branch });
    return {
      stdout: `Fetched ${info.owner}/${info.repo}@${info.branch} (${info.commitSha.slice(0, 7)})`,
      stderr: '',
    };
  }

  const api = {
    client: github,
    currentUserJson,
    syncAuthToZed,
    signOut,
    openSignInDialog,
    openCloneDialog,
    openForkDialog,
    openCommitPushDialog,
    openPullRequestsDialog,
    openCloseRepoDialog,
    pushFromZed,
    pullFromZed,
    fetchFromZed,
  };
  globalThis.zedGitHub = api;

  const hashAuth = consumeGitHubHashFragment();
  if (hashAuth?.token) {
    github.signInWithToken(hashAuth.token)
      .then(user => {
        syncAuthToZed();
        notify(`Signed in to GitHub as @${user.login}.`);
      })
      .catch(error => notify(error?.message || 'GitHub OAuth sign-in failed.'));
  } else if (hashAuth?.error) {
    notify(`GitHub OAuth error: ${hashAuth.error}`);
  }
  return api;
}
