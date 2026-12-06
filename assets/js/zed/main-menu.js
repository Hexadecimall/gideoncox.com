import { GitHubClient, parseRepoSpec } from './github-client.js?v=gh-1';
import { PROVIDER_PRESETS } from '/lma/runtime/external-providers.js?v=ext-1';

const PROVIDER_STORAGE_KEY = 'zed.external-providers.v1';

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else if (v !== false && v != null) node.setAttribute(k, String(v));
  }
  node.append(...children.filter(c => c != null));
  return node;
}

function topNavigate(href) {
  try { window.top.location.href = href; } catch { location.href = href; }
}

async function deleteIndexedDbPrefix(prefix) {
  if (typeof indexedDB === 'undefined') return;
  const db = await new Promise(resolve => {
    const req = indexedDB.open('zed-workspace-files', 1);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
  if (!db) return;
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['entries', 'state'], 'readwrite');
      const entries = tx.objectStore('entries');
      const state = tx.objectStore('state');
      const keysReq = entries.getAllKeys();
      keysReq.onsuccess = () => {
        for (const key of keysReq.result ?? []) {
          if (key === prefix || String(key).startsWith(prefix + '/')) entries.delete(key);
        }
        const revReq = state.get('revision');
        revReq.onsuccess = () => state.put((Number(revReq.result) || 0) + 1, 'revision');
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function installMainMenu(zed, host) {
  if (document.querySelector('#zed-menubar')) return null;

  const github = new GitHubClient();
  globalThis.zedGitHub = github;

  let activeMenu = null;
  const menuButtons = new Map();
  const menuPopups = new Map();

  const bar = el('header', { id: 'zed-menubar', class: 'zed-menubar', role: 'menubar', 'aria-label': 'Zed main menu' });
  const left = el('div', { class: 'zed-menubar-left' });
  const right = el('div', { class: 'zed-menubar-right' });

  const repoPill = el('button', { type: 'button', class: 'zed-pill', hidden: true, onclick: () => openCommitDialog() });
  const aiPill = el('button', { type: 'button', class: 'zed-pill', onclick: () => openProvidersDialog() }, 'AI Providers');
  const ghPill = el('button', { type: 'button', class: 'zed-pill zed-pill-accent', onclick: () => openGitHubAuthDialog() }, 'Sign in with GitHub');

  function notify(message) {
    try { zed?.show_database_notice?.(message); } catch { /* optional */ }
  }

  function activeWorkspace() {
    return github.listWorkspaces()[0] ?? null;
  }

  function updatePills() {
    const ws = activeWorkspace();
    if (ws) {
      repoPill.hidden = false;
      repoPill.textContent = `${ws.owner}/${ws.repo} · ${ws.branch}`;
      repoPill.title = 'Commit, push, or manage pull requests';
    } else {
      repoPill.hidden = true;
    }

    const connected = globalThis.zedLma?.external?.listConnected?.() ?? [];
    if (connected.length) {
      const total = connected.reduce((sum, p) => sum + p.models.length, 0);
      aiPill.textContent = connected.length === 1
        ? `${connected[0].name} (${total})`
        : `${connected.length} AI providers (${total})`;
      aiPill.dataset.connected = 'true';
    } else {
      aiPill.textContent = 'AI Providers';
      delete aiPill.dataset.connected;
    }

    ghPill.replaceChildren();
    if (github.signedIn) {
      ghPill.dataset.signedIn = 'true';
      if (github.user.avatar_url) {
        ghPill.append(el('img', { src: github.user.avatar_url, alt: '', class: 'zed-gh-avatar', referrerpolicy: 'no-referrer', crossorigin: 'anonymous' }));
      }
      ghPill.append(el('span', { text: `@${github.user.login}` }));
      ghPill.title = `Signed in to GitHub as @${github.user.login}`;
    } else {
      delete ghPill.dataset.signedIn;
      ghPill.textContent = 'Sign in with GitHub';
      ghPill.title = 'Sign in with GitHub to clone, fork, commit, push, and manage PRs';
    }
  }

  function closeMenus() {
    if (!activeMenu) return;
    menuButtons.get(activeMenu)?.setAttribute('aria-expanded', 'false');
    const popup = menuPopups.get(activeMenu);
    if (popup) popup.hidden = true;
    activeMenu = null;
  }

  function openMenu(id) {
    if (activeMenu === id) { closeMenus(); return; }
    closeMenus();
    activeMenu = id;
    menuButtons.get(id)?.setAttribute('aria-expanded', 'true');
    const popup = menuPopups.get(id);
    if (popup) popup.hidden = false;
  }

  function addMenu(id, label, items, { brand = false } = {}) {
    const wrap = el('div', { class: 'zed-menu-wrap' });
    const btn = el('button', {
      type: 'button',
      class: brand ? 'zed-menu-btn zed-menu-brand' : 'zed-menu-btn',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      onclick: event => { event.stopPropagation(); openMenu(id); },
      onmouseenter: () => { if (activeMenu && activeMenu !== id) openMenu(id); },
    }, label);
    const popup = el('div', { class: 'zed-menu-popup', role: 'menu', hidden: true });
    for (const item of items) {
      if (item === 'sep') {
        popup.append(el('hr', { class: 'zed-menu-sep' }));
        continue;
      }
      popup.append(el('button', {
        type: 'button',
        role: 'menuitem',
        class: 'zed-menu-item',
        onclick: () => { closeMenus(); item.action(); },
      },
      el('span', { text: item.label }),
      item.hint ? el('kbd', { text: item.hint }) : null));
    }
    menuButtons.set(id, btn);
    menuPopups.set(id, popup);
    wrap.append(btn, popup);
    left.append(wrap);
  }

  function showDialog(titleText, build) {
    closeMenus();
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

  async function enableAiInSettings(desktopUrl = '') {
    const path = '/home/web/.config/zed/settings.json';
    let current = {};
    try {
      const bytes = await zed.read_browser_file(path);
      current = JSON.parse(new TextDecoder().decode(bytes));
    } catch { current = {}; }
    current.disable_ai = false;
    if (desktopUrl) {
      current.language_models = {
        ...(current.language_models || {}),
        lma: { ...(current.language_models?.lma || {}), desktop_url: desktopUrl },
      };
    }
    await zed.write_browser_file(path, new TextEncoder().encode(JSON.stringify(current, null, 2) + '\n'));
    try { globalThis.siteAccount?.push?.('zed'); } catch { /* optional */ }
  }

  // ── GitHub Auth Dialog ────────────────────────────────────────────────────
  function openGitHubAuthDialog() {
    showDialog(github.signedIn ? 'GitHub Account' : 'Sign in with GitHub', (body, dialog) => {
      const status = el('p', { class: 'dialog-error', role: 'status' });
      if (github.signedIn) {
        const card = el('div', { class: 'zed-gh-profile' },
          github.user.avatar_url ? el('img', { src: github.user.avatar_url, alt: '', class: 'zed-gh-avatar-lg', referrerpolicy: 'no-referrer', crossorigin: 'anonymous' }) : null,
          el('div', {},
            el('strong', { text: github.user.name || github.user.login }),
            el('div', { class: 'zed-muted', text: `@${github.user.login}` })));
        const actions = el('div', { class: 'dialog-actions' },
          el('button', { type: 'button', onclick: () => { dialog.close(); openCloneDialog(); } }, 'Clone repo…'),
          el('button', { type: 'button', onclick: () => { dialog.close(); openProvidersDialog('github'); } }, 'Use GitHub Models'),
          el('button', {
            type: 'button',
            onclick: () => {
              github.signOut();
              updatePills();
              notify('Signed out of GitHub.');
              dialog.close();
            },
          }, 'Sign out'));
        body.append(card, status, actions);
        return;
      }

      const intro = el('p', { class: 'zed-muted', text: 'Connect GitHub to clone, fork, commit, push, open/merge/close pull requests, and use GitHub Models directly inside Zed.' });
      const tokenLabel = el('label', { text: 'GitHub Personal Access Token' });
      const tokenInput = el('input', { type: 'password', autocomplete: 'off', placeholder: 'ghp_... or github_pat_...', required: true });
      tokenLabel.append(tokenInput);
      const rememberWrap = el('label', { class: 'zed-check' });
      const remember = el('input', { type: 'checkbox' });
      rememberWrap.append(remember, el('span', { text: 'Remember token in this browser' }));
      const help = el('p', { class: 'zed-muted' },
        'Create a token with ', el('code', { text: 'repo' }), ' scope (plus ', el('code', { text: 'models:read' }), ' for GitHub Models) at ',
        el('a', { href: 'https://github.com/settings/tokens', target: '_blank', rel: 'noopener noreferrer', text: 'github.com/settings/tokens ↗' }));

      const submitBtn = el('button', { type: 'submit', class: 'zed-btn-primary', text: 'Sign in with GitHub' });
      const form = el('form', {
        onsubmit: async event => {
          event.preventDefault();
          status.textContent = '';
          submitBtn.disabled = true;
          try {
            const user = await github.signInWithToken(tokenInput.value, { remember: remember.checked });
            // Also link to gideoncox.com account server when enabled.
            if (globalThis.siteAccount?.enabled && globalThis.siteAccount?.client) {
              try {
                await globalThis.siteAccount.client.request('github/token', { token: tokenInput.value.trim() }, false);
                await globalThis.siteAccount.refresh();
              } catch { /* standalone GitHub auth still succeeded */ }
            }
            updatePills();
            notify(`Signed in to GitHub as @${user.login}.`);
            dialog.close();
          } catch (err) {
            status.textContent = err.message || 'GitHub sign-in failed.';
          } finally {
            submitBtn.disabled = false;
          }
        },
      }, tokenLabel, rememberWrap, help, status, el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        submitBtn));
      body.append(intro, form);
      tokenInput.focus();
    });
  }

  // ── Clone Repository Dialog ───────────────────────────────────────────────
  function openCloneDialog(prefill = '') {
    showDialog('Clone GitHub Repository', (body, dialog) => {
      const status = el('p', { class: 'dialog-error', role: 'status' });
      const progress = el('p', { class: 'zed-muted', role: 'status' });
      const repoLabel = el('label', { text: 'Repository (owner/repo or URL)' });
      const repoInput = el('input', { type: 'text', placeholder: 'Hexadecimall/gideoncox.com', value: prefill, required: true });
      repoLabel.append(repoInput);
      const branchLabel = el('label', { text: 'Branch (optional — defaults to repository default)' });
      const branchInput = el('input', { type: 'text', placeholder: 'main' });
      branchLabel.append(branchInput);

      const repoPickerWrap = el('div', { class: 'zed-repo-list-wrap' });
      if (github.signedIn) {
        repoPickerWrap.append(el('p', { class: 'zed-muted', text: 'Loading your repositories…' }));
        github.listRepos().then(repos => {
          repoPickerWrap.replaceChildren();
          if (!repos.length) return;
          const selLabel = el('label', { text: 'Or pick from your repositories' });
          const sel = el('select', { size: Math.min(6, repos.length), onchange: () => {
            repoInput.value = sel.value;
            const chosen = repos.find(r => r.full_name === sel.value);
            if (chosen) branchInput.placeholder = chosen.default_branch;
          } });
          for (const r of repos) {
            sel.append(new Option(`${r.full_name}${r.private ? ' (private)' : ''}`, r.full_name));
          }
          selLabel.append(sel);
          repoPickerWrap.append(selLabel);
        }).catch(err => {
          repoPickerWrap.replaceChildren(el('p', { class: 'zed-muted', text: err.message }));
        });
      }

      const cloneBtn = el('button', { type: 'submit', class: 'zed-btn-primary', text: 'Clone into Zed' });
      const form = el('form', {
        onsubmit: async event => {
          event.preventDefault();
          status.textContent = '';
          cloneBtn.disabled = true;
          try {
            const { owner, repo } = parseRepoSpec(repoInput.value);
            progress.textContent = `Fetching ${owner}/${repo}…`;
            const result = await github.cloneRepo({
              owner,
              repo,
              branch: branchInput.value.trim(),
              writeFile: (path, bytes) => zed.write_browser_file(path, bytes),
              onProgress: (done, total, file) => {
                progress.textContent = `Cloning ${done}/${total}: ${file}`;
              },
            });
            updatePills();
            const firstFile = Object.keys(result.workspace.files).find(f => /^readme/i.test(f)) || Object.keys(result.workspace.files)[0];
            if (firstFile && typeof zed.open_file === 'function') {
              await zed.open_file(`${result.workspace.root}/${firstFile}`).catch(() => {});
            }
            const skipNote = result.skipped ? ` (${result.skipped} oversized/extra files skipped)` : '';
            notify(`Cloned ${owner}/${repo} (${result.count} files) to ${result.workspace.root}${skipNote}.`);
            dialog.close();
          } catch (err) {
            status.textContent = err.message || 'Clone failed.';
          } finally {
            cloneBtn.disabled = false;
          }
        },
      }, repoLabel, branchLabel, repoPickerWrap, progress, status, el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        cloneBtn));
      body.append(form);
      repoInput.focus();
    });
  }

  // ── Fork Repository Dialog ────────────────────────────────────────────────
  function openForkDialog() {
    if (!github.signedIn) { openGitHubAuthDialog(); return; }
    showDialog('Fork GitHub Repository', (body, dialog) => {
      const status = el('p', { class: 'dialog-error', role: 'status' });
      const info = el('p', { class: 'zed-muted', text: `Fork any repository into @${github.user.login}.` });
      const repoLabel = el('label', { text: 'Upstream repository (owner/repo or URL)' });
      const repoInput = el('input', { type: 'text', placeholder: 'owner/repository', required: true });
      repoLabel.append(repoInput);
      const cloneAfter = el('label', { class: 'zed-check' });
      const cloneCheck = el('input', { type: 'checkbox', checked: true });
      cloneAfter.append(cloneCheck, el('span', { text: 'Open Clone dialog for the fork immediately' }));

      const forkBtn = el('button', { type: 'submit', class: 'zed-btn-primary', text: 'Fork repository' });
      const form = el('form', {
        onsubmit: async event => {
          event.preventDefault();
          status.textContent = '';
          forkBtn.disabled = true;
          try {
            const { owner, repo } = parseRepoSpec(repoInput.value);
            const forked = await github.forkRepo(owner, repo);
            notify(`Forked to ${forked.full_name}.`);
            dialog.close();
            if (cloneCheck.checked) openCloneDialog(forked.full_name);
          } catch (err) {
            status.textContent = err.message || 'Fork failed.';
          } finally {
            forkBtn.disabled = false;
          }
        },
      }, info, repoLabel, cloneAfter, status, el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        forkBtn));
      body.append(form);
      repoInput.focus();
    });
  }

  // ── Commit & Push Dialog ──────────────────────────────────────────────────
  function openCommitDialog() {
    const workspaces = github.listWorkspaces();
    if (!workspaces.length) {
      openCloneDialog();
      return;
    }
    showDialog('Commit & Push to GitHub', (body, dialog) => {
      let currentWs = workspaces[0];
      let currentChanges = [];
      const status = el('p', { class: 'dialog-error', role: 'status' });
      const wsSelect = el('select', { onchange: () => {
        currentWs = workspaces.find(w => w.root === wsSelect.value) || workspaces[0];
        void scanChanges();
      } });
      for (const ws of workspaces) {
        wsSelect.append(new Option(`${ws.owner}/${ws.repo} (${ws.branch})`, ws.root));
      }
      const wsLabel = el('label', { text: 'Cloned repository' }, wsSelect);
      const changeList = el('div', { class: 'zed-change-list' }, el('p', { class: 'zed-muted', text: 'Scanning workspace changes…' }));
      const msgLabel = el('label', { text: 'Commit message' });
      const msgInput = el('input', { type: 'text', placeholder: 'Describe your changes', required: true });
      msgLabel.append(msgInput);
      const branchLabel = el('label', { text: 'Push to new branch (leave blank to push to current branch)' });
      const branchInput = el('input', { type: 'text', placeholder: currentWs.branch });
      branchLabel.append(branchInput);

      const pushBtn = el('button', { type: 'submit', class: 'zed-btn-primary', text: 'Commit & Push', disabled: true });

      async function scanChanges() {
        changeList.replaceChildren(el('p', { class: 'zed-muted', text: 'Scanning changes…' }));
        branchInput.placeholder = currentWs.branch;
        status.textContent = '';
        try {
          const res = await github.computeChanges(
            currentWs,
            async () => JSON.parse(await zed.list_browser_paths()),
            path => zed.read_browser_file(path),
          );
          currentChanges = res.all;
          changeList.replaceChildren();
          if (!currentChanges.length) {
            changeList.append(el('p', { class: 'zed-muted', text: 'Working tree matches last cloned/pushed commit.' }));
            pushBtn.disabled = true;
            return;
          }
          for (const ch of currentChanges) {
            const row = el('label', { class: 'zed-check zed-change-row' });
            const cb = el('input', { type: 'checkbox', checked: true, 'data-path': ch.path });
            row.append(cb, el('span', { class: `zed-badge zed-badge-${ch.status}`, text: ch.status[0].toUpperCase() }), el('code', { text: ch.path }));
            changeList.append(row);
          }
          pushBtn.disabled = false;
        } catch (err) {
          status.textContent = err.message || 'Could not compute diff.';
        }
      }

      const form = el('form', {
        onsubmit: async event => {
          event.preventDefault();
          if (!github.signedIn) { dialog.close(); openGitHubAuthDialog(); return; }
          status.textContent = '';
          const selectedPaths = new Set([...changeList.querySelectorAll('input[type=checkbox]:checked')].map(cb => cb.dataset.path));
          const chosen = currentChanges.filter(ch => selectedPaths.has(ch.path));
          if (!chosen.length) { status.textContent = 'Select at least one file.'; return; }
          pushBtn.disabled = true;
          try {
            const res = await github.commitAndPush({
              workspace: currentWs,
              message: msgInput.value,
              changes: chosen,
              newBranch: branchInput.value,
            });
            updatePills();
            notify(`Pushed ${res.commitSha.slice(0, 7)} to ${currentWs.owner}/${currentWs.repo}@${res.branch}.`);
            dialog.close();
          } catch (err) {
            status.textContent = err.message || 'Commit & push failed.';
          } finally {
            pushBtn.disabled = false;
          }
        },
      }, wsLabel, changeList, msgLabel, branchLabel, status, el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => { dialog.close(); openPullRequestsDialog(currentWs); } }, 'Pull Requests…'),
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        pushBtn));

      body.append(form);
      void scanChanges();
    });
  }

  // ── Pull Requests Dialog (List / Create / Merge / Close / Reopen) ─────────
  function openPullRequestsDialog(initialWs = activeWorkspace()) {
    showDialog('GitHub Pull Requests', (body, dialog) => {
      const status = el('p', { class: 'dialog-error', role: 'status' });
      const repoInput = el('input', {
        type: 'text',
        placeholder: 'owner/repo',
        value: initialWs ? `${initialWs.owner}/${initialWs.repo}` : '',
      });
      const stateSelect = el('select', { onchange: () => void loadPrs() },
        new Option('Open PRs', 'open'),
        new Option('Closed PRs', 'closed'));
      const loadBtn = el('button', { type: 'button', text: 'Load', onclick: () => void loadPrs() });
      const topRow = el('div', { class: 'zed-inline-row' }, repoInput, stateSelect, loadBtn);
      const listWrap = el('div', { class: 'zed-pr-list' });

      async function loadPrs() {
        status.textContent = '';
        if (!repoInput.value.trim()) {
          listWrap.replaceChildren(el('p', { class: 'zed-muted', text: 'Enter a repository (owner/repo) to view or create pull requests.' }));
          return;
        }
        listWrap.replaceChildren(el('p', { class: 'zed-muted', text: 'Loading pull requests…' }));
        try {
          const { owner, repo } = parseRepoSpec(repoInput.value);
          const prs = await github.listPullRequests(owner, repo, stateSelect.value);
          listWrap.replaceChildren();
          if (!prs.length) {
            listWrap.append(el('p', { class: 'zed-muted', text: `No ${stateSelect.value} pull requests.` }));
            return;
          }
          for (const pr of prs) {
            const row = el('div', { class: 'zed-pr-item' },
              el('div', { class: 'zed-pr-info' },
                el('a', { href: pr.html_url, target: '_blank', rel: 'noopener noreferrer', text: `#${pr.number} ${pr.title}` }),
                el('div', { class: 'zed-muted', text: `${pr.head} → ${pr.base} · @${pr.author}${pr.draft ? ' · draft' : ''}` })),
              el('div', { class: 'zed-pr-actions' },
                pr.state === 'open' ? el('button', {
                  type: 'button',
                  text: 'Merge',
                  onclick: async () => {
                    status.textContent = '';
                    try {
                      await github.mergePullRequest({ owner, repo, number: pr.number });
                      notify(`Merged PR #${pr.number}.`);
                      await loadPrs();
                    } catch (err) { status.textContent = err.message; }
                  },
                }) : null,
                el('button', {
                  type: 'button',
                  text: pr.state === 'open' ? 'Close' : 'Reopen',
                  onclick: async () => {
                    status.textContent = '';
                    try {
                      const nextState = pr.state === 'open' ? 'closed' : 'open';
                      await github.updatePullRequestState({ owner, repo, number: pr.number, state: nextState });
                      notify(`${nextState === 'closed' ? 'Closed' : 'Reopened'} PR #${pr.number}.`);
                      await loadPrs();
                    } catch (err) { status.textContent = err.message; }
                  },
                })));
            listWrap.append(row);
          }
        } catch (err) {
          listWrap.replaceChildren();
          status.textContent = err.message || 'Could not load pull requests.';
        }
      }

      // Create PR form
      const titleInput = el('input', { type: 'text', placeholder: 'Pull request title', required: true });
      const headInput = el('input', { type: 'text', placeholder: 'Head branch (e.g. feature)', value: initialWs?.branch || '' });
      const baseInput = el('input', { type: 'text', placeholder: 'Base branch (e.g. main)', value: initialWs?.defaultBranch || 'main' });
      const prBody = el('textarea', { rows: 3, placeholder: 'Description (optional)' });
      const createBtn = el('button', { type: 'submit', class: 'zed-btn-primary', text: 'Create Pull Request' });
      const createForm = el('details', { class: 'zed-pr-create' },
        el('summary', { text: 'New Pull Request' }),
        el('form', {
          onsubmit: async event => {
            event.preventDefault();
            if (!github.signedIn) { dialog.close(); openGitHubAuthDialog(); return; }
            status.textContent = '';
            createBtn.disabled = true;
            try {
              const { owner, repo } = parseRepoSpec(repoInput.value);
              const pr = await github.createPullRequest({
                owner,
                repo,
                title: titleInput.value,
                head: headInput.value.trim(),
                base: baseInput.value.trim() || 'main',
                body: prBody.value,
              });
              titleInput.value = '';
              prBody.value = '';
              notify(`Created PR #${pr.number}: ${pr.title}`);
              stateSelect.value = 'open';
              await loadPrs();
            } catch (err) {
              status.textContent = err.message || 'Could not create pull request.';
            } finally {
              createBtn.disabled = false;
            }
          },
        },
        el('label', { text: 'Title' }, titleInput),
        el('div', { class: 'zed-inline-row' },
          el('label', { text: 'Head branch' }, headInput),
          el('label', { text: 'Base branch' }, baseInput)),
        el('label', { text: 'Description' }, prBody),
        el('div', { class: 'dialog-actions' }, createBtn)));

      body.append(topRow, listWrap, createForm, status, el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Done')));
      if (repoInput.value.trim()) void loadPrs();
    });
  }

  // ── Close / Clean Cloned Repo Dialog ──────────────────────────────────────
  function openCloseRepoDialog() {
    const workspaces = github.listWorkspaces();
    showDialog('Close Cloned Repository', (body, dialog) => {
      if (!workspaces.length) {
        body.append(el('p', { class: 'zed-muted', text: 'No GitHub repositories are cloned in this browser workspace.' }),
          el('div', { class: 'dialog-actions' }, el('button', { type: 'button', onclick: () => dialog.close() }, 'Close')));
        return;
      }
      const status = el('p', { class: 'dialog-error', role: 'status' });
      const list = el('div', { class: 'zed-pr-list' });
      for (const ws of workspaces) {
        const row = el('div', { class: 'zed-pr-item' },
          el('div', { class: 'zed-pr-info' },
            el('strong', { text: `${ws.owner}/${ws.repo}` }),
            el('div', { class: 'zed-muted', text: `${ws.root} · branch ${ws.branch}` })),
          el('div', { class: 'zed-pr-actions' },
            el('button', {
              type: 'button',
              text: 'Close & remove files',
              onclick: async () => {
                try {
                  github.removeWorkspaceRecord(ws.root);
                  await deleteIndexedDbPrefix(ws.root);
                  updatePills();
                  notify(`Closed ${ws.owner}/${ws.repo}. Reloading workspace…`);
                  dialog.close();
                  location.reload();
                } catch (err) { status.textContent = err.message; }
              },
            })));
        list.append(row);
      }
      body.append(el('p', { class: 'zed-muted', text: 'Closing removes the cloned files from browser storage (pushed commits remain on GitHub).' }),
        list, status, el('div', { class: 'dialog-actions' }, el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel')));
    });
  }

  // ── External AI Providers Dialog ──────────────────────────────────────────
  function saveProviderConfig(entry, remember) {
    try {
      const store = remember ? localStorage : sessionStorage;
      const list = JSON.parse(store.getItem(PROVIDER_STORAGE_KEY) || '[]').filter(item => item.provider !== entry.provider || item.url !== entry.url);
      list.push(entry);
      store.setItem(PROVIDER_STORAGE_KEY, JSON.stringify(list));
    } catch { /* optional */ }
  }

  function removeProviderConfig(id) {
    for (const store of [sessionStorage, localStorage]) {
      try {
        const list = JSON.parse(store.getItem(PROVIDER_STORAGE_KEY) || '[]').filter(item => item.id !== id && item.provider !== id);
        store.setItem(PROVIDER_STORAGE_KEY, JSON.stringify(list));
      } catch { /* optional */ }
    }
  }

  function openProvidersDialog(initialProvider = 'openai') {
    showDialog('External AI Providers in Zed', (body, dialog) => {
      const status = el('p', { class: 'dialog-error', role: 'status' });
      const info = el('p', { class: 'zed-muted', text: 'Connect OpenAI, Anthropic, Google Gemini, OpenRouter, GitHub Models, Groq, xAI, or a custom OpenAI-compatible API. Connected models are served through Zed’s LMA provider with Agent tool support.' });

      const connectedWrap = el('div', { class: 'zed-pr-list' });
      function renderConnected() {
        const connected = globalThis.zedLma?.external?.listConnected?.() ?? [];
        connectedWrap.replaceChildren();
        if (!connected.length) {
          connectedWrap.append(el('p', { class: 'zed-muted', text: 'No external providers connected yet.' }));
          return;
        }
        for (const conn of connected) {
          connectedWrap.append(el('div', { class: 'zed-pr-item' },
            el('div', { class: 'zed-pr-info' },
              el('strong', { text: `${conn.name} (${conn.models.length} model${conn.models.length === 1 ? '' : 's'})` }),
              el('div', { class: 'zed-muted', text: `${conn.baseUrl} · e.g. ${conn.models.slice(0, 3).join(', ')}` })),
            el('div', { class: 'zed-pr-actions' },
              el('button', {
                type: 'button',
                text: 'Disconnect',
                onclick: async () => {
                  await globalThis.zedLma.manage('external-disconnect', { provider: conn.id });
                  removeProviderConfig(conn.id);
                  updatePills();
                  renderConnected();
                },
              }))));
        }
      }

      const presetSelect = el('select', { onchange: () => syncPreset() });
      for (const preset of Object.values(PROVIDER_PRESETS)) {
        presetSelect.append(new Option(preset.name, preset.id));
      }
      presetSelect.value = Object.hasOwn(PROVIDER_PRESETS, initialProvider) ? initialProvider : 'openai';

      const urlInput = el('input', { type: 'url', placeholder: 'https://api.openai.com/v1', required: true });
      const keyInput = el('input', { type: 'password', autocomplete: 'off', placeholder: 'API key' });
      const customModelInput = el('input', { type: 'text', placeholder: 'Optional: override model ID (auto-discovered by default)' });
      const rememberWrap = el('label', { class: 'zed-check' });
      const rememberCheck = el('input', { type: 'checkbox' });
      rememberWrap.append(rememberCheck, el('span', { text: 'Remember API key in this browser' }));

      function syncPreset() {
        const preset = PROVIDER_PRESETS[presetSelect.value] || PROVIDER_PRESETS.custom;
        urlInput.value = preset.baseUrl;
        keyInput.placeholder = preset.keyPlaceholder;
        if (preset.id === 'github' && github.signedIn && !keyInput.value) {
          keyInput.value = github.token;
        }
      }
      syncPreset();

      const connectBtn = el('button', { type: 'submit', class: 'zed-btn-primary', text: 'Connect provider' });
      const form = el('form', {
        onsubmit: async event => {
          event.preventDefault();
          status.textContent = '';
          connectBtn.disabled = true;
          try {
            const presetId = presetSelect.value;
            const res = await globalThis.zedLma.manage('external-connect', {
              provider: presetId,
              url: urlInput.value.trim(),
              key: keyInput.value.trim(),
              customModel: customModelInput.value.trim(),
            });
            saveProviderConfig({
              id: res.provider.id,
              provider: presetId,
              url: res.provider.baseUrl,
              key: keyInput.value.trim(),
              customModel: customModelInput.value.trim(),
            }, rememberCheck.checked);
            await enableAiInSettings(res.provider.baseUrl).catch(() => {});
            updatePills();
            renderConnected();
            notify(`Connected ${res.provider.name} (${res.models.length} models). Open Agent Panel → Settings → LMA → Connect to pick a model.`);
            keyInput.value = '';
          } catch (err) {
            status.textContent = err.message || 'Could not connect provider.';
          } finally {
            connectBtn.disabled = false;
          }
        },
      },
      el('label', { text: 'Provider' }, presetSelect),
      el('label', { text: 'Endpoint URL' }, urlInput),
      el('label', { text: 'API Key' }, keyInput),
      el('label', { text: 'Model ID (optional)' }, customModelInput),
      rememberWrap,
      status,
      el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => topNavigate('/lma/') }, 'Open Local LMA'),
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Close'),
        connectBtn));

      body.append(info, connectedWrap, form);
      renderConnected();
    });
  }

  // Restore saved external providers silently on startup
  async function restoreSavedProviders() {
    if (!globalThis.zedLma) return;
    const saved = [];
    for (const store of [sessionStorage, localStorage]) {
      try {
        const items = JSON.parse(store.getItem(PROVIDER_STORAGE_KEY) || '[]');
        if (Array.isArray(items)) saved.push(...items);
      } catch { /* optional */ }
    }
    const seen = new Set();
    for (const item of saved) {
      const k = `${item.provider}:${item.url}`;
      if (seen.has(k)) continue;
      seen.add(k);
      await globalThis.zedLma.manage('external-connect', item).catch(() => {});
    }
    updatePills();
  }

  // Assemble the Main Menu Bar
  addMenu('zed', 'g.', [
    { label: 'Back to gideoncox.com', action: () => topNavigate('/') },
    { label: 'LMA Local AI Chat', action: () => topNavigate('/lma/') },
    { label: 'Ark Terminal', action: () => topNavigate('/terminal/') },
    { label: 'Account', action: () => topNavigate('/account/') },
    { label: 'Site Settings', action: () => topNavigate('/settings/') },
    'sep',
    { label: 'Toggle Fullscreen', action: () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else document.documentElement.requestFullscreen?.().catch(() => {});
    } },
    { label: 'Reload Workspace', action: () => location.reload() },
  ], { brand: true });

  addMenu('file', 'File', [
    { label: 'Open Browser File / Folder…', action: () => globalThis.zedBrowserDialogs?.openPaths?.({ files: true, directories: true }) },
    { label: 'Import from Computer…', action: () => globalThis.zedBrowserDialogs?.pickDevicePath?.(false) },
    { label: 'Open Local Folder…', action: () => globalThis.zedBrowserDialogs?.pickDevicePath?.(true) },
    { label: 'Save Active File', action: () => { try { zed?.save_file?.(); } catch { /* optional */ } } },
    'sep',
    { label: 'Open Zed settings.json', action: () => zed?.open_file?.('/home/web/.config/zed/settings.json') },
    { label: 'Open Zed keymap.json', action: () => zed?.open_file?.('/home/web/.config/zed/keymap.json') },
  ]);

  addMenu('github', 'GitHub', [
    { label: 'Sign in with GitHub / Account…', action: () => openGitHubAuthDialog() },
    'sep',
    { label: 'Clone Repository…', action: () => openCloneDialog() },
    { label: 'Fork Repository…', action: () => openForkDialog() },
    { label: 'Commit & Push…', action: () => openCommitDialog() },
    { label: 'Pull Requests (Create / Merge / Close)…', action: () => openPullRequestsDialog() },
    'sep',
    { label: 'Close Cloned Repository…', action: () => openCloseRepoDialog() },
  ]);

  addMenu('providers', 'AI Providers', [
    { label: 'Configure External Providers…', action: () => openProvidersDialog('openai') },
    { label: 'Connect OpenAI…', action: () => openProvidersDialog('openai') },
    { label: 'Connect Anthropic…', action: () => openProvidersDialog('anthropic') },
    { label: 'Connect Google Gemini…', action: () => openProvidersDialog('gemini') },
    { label: 'Connect OpenRouter…', action: () => openProvidersDialog('openrouter') },
    { label: 'Connect GitHub Models…', action: () => openProvidersDialog('github') },
    'sep',
    { label: 'Enable AI in Zed Settings', action: async () => {
      await enableAiInSettings();
      notify('Enabled AI in /home/web/.config/zed/settings.json.');
    } },
    { label: 'Open Local LMA Chat', action: () => topNavigate('/lma/') },
  ]);

  right.append(repoPill, aiPill, ghPill);
  bar.append(left, right);
  document.body.prepend(bar);
  document.documentElement.style.setProperty('--menubar-height', '32px');

  document.addEventListener('click', event => {
    if (activeMenu && !bar.contains(event.target)) closeMenus();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && activeMenu) closeMenus();
  });

  updatePills();
  void restoreSavedProviders();
  return { github, updatePills, openGitHubAuthDialog, openCloneDialog, openForkDialog, openCommitDialog, openPullRequestsDialog, openProvidersDialog };
}
