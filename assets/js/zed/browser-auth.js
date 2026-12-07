const PROXY_STORAGE_KEY = 'zed.auth.proxyUrl';
const PROXIED_HOSTS = new Set([
  'zed.dev',
  'cloud.zed.dev',
  'auth.openai.com',
  'chatgpt.com',
  'auth.x.ai',
  'github.com',
]);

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

export function normalizeProxyUrl(raw) {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Enter a valid Cloudflare Worker URL (https://...).');
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(loopback && parsed.protocol === 'http:')) {
    throw new Error('Proxy URL must use HTTPS (or http://127.0.0.1 for local testing).');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Proxy URL must not contain embedded credentials.');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

export function shouldProxyUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return PROXIED_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function rewriteProxiedUrl(rawUrl, proxyUrl) {
  if (!proxyUrl || !shouldProxyUrl(rawUrl)) return rawUrl;
  return `${proxyUrl}/proxy?url=${encodeURIComponent(rawUrl)}`;
}

export function parseZedCallbackUrl(raw) {
  const input = String(raw ?? '').trim();
  if (!input) throw new Error('Paste the full callback URL from your browser address bar.');
  let parsed;
  try {
    parsed = input.startsWith('http://') || input.startsWith('https://')
      ? new URL(input)
      : new URL(`http://127.0.0.1/?${input.replace(/^\?/, '')}`);
  } catch {
    throw new Error('Could not parse that callback URL.');
  }
  const userId = parsed.searchParams.get('user_id')?.trim();
  const accessToken = parsed.searchParams.get('access_token')?.trim();
  if (!userId || !accessToken) {
    throw new Error('That URL is missing user_id or access_token. Copy the entire http://127.0.0.1:... URL after signing in on zed.dev.');
  }
  return { user_id: userId, access_token: accessToken };
}

export function parseOAuthQueryFromCallback(raw) {
  const input = String(raw ?? '').trim();
  if (!input) throw new Error('Paste the full callback URL from your browser address bar.');
  let parsed;
  try {
    parsed = input.startsWith('http://') || input.startsWith('https://')
      ? new URL(input)
      : new URL(`http://127.0.0.1/callback?${input.replace(/^\?/, '')}`);
  } catch {
    throw new Error('Could not parse that callback URL.');
  }
  const query = parsed.search.replace(/^\?/, '');
  if (!query || (!parsed.searchParams.get('code') && !parsed.searchParams.get('error'))) {
    throw new Error('That URL is missing the OAuth code parameter. Copy the full redirected localhost URL.');
  }
  return query;
}

export function consumeGitHubHashFragment(loc = globalThis.location, hist = globalThis.history) {
  if (!loc?.hash || loc.hash.length < 2) return null;
  const params = new URLSearchParams(loc.hash.slice(1));
  const token = params.get('gh_token');
  const error = params.get('gh_error');
  if (!token && !error) return null;
  try {
    hist?.replaceState?.(null, '', `${loc.pathname}${loc.search}`);
  } catch { /* ignore */ }
  return { token: token || '', error: error || '' };
}

export async function installBrowserAuth(zed) {
  let configuredProxyUrl = '';
  let githubOAuthAvailable = false;

  try {
    const saved = localStorage.getItem(PROXY_STORAGE_KEY);
    if (saved) configuredProxyUrl = normalizeProxyUrl(saved);
  } catch { /* ignore */ }

  try {
    const res = await fetch('/assets/zed-proxy.json', { cache: 'no-cache', credentials: 'omit' });
    if (res.ok) {
      const cfg = await res.json();
      if (cfg?.proxyUrl && !configuredProxyUrl) {
        configuredProxyUrl = normalizeProxyUrl(cfg.proxyUrl);
      }
    }
  } catch { /* optional static config */ }

  async function probeHealth() {
    if (!configuredProxyUrl) {
      githubOAuthAvailable = false;
      return { ok: false, githubOAuth: false };
    }
    try {
      const res = await fetch(`${configuredProxyUrl}/health`, { credentials: 'omit', cache: 'no-store' });
      const data = await res.json().catch(() => null);
      githubOAuthAvailable = Boolean(res.ok && data?.githubOAuth);
      return { ok: Boolean(res.ok && data?.ok), githubOAuth: githubOAuthAvailable };
    } catch {
      githubOAuthAvailable = false;
      return { ok: false, githubOAuth: false };
    }
  }

  function setProxyUrl(raw) {
    const normalized = normalizeProxyUrl(raw);
    configuredProxyUrl = normalized;
    try {
      if (normalized) localStorage.setItem(PROXY_STORAGE_KEY, normalized);
      else localStorage.removeItem(PROXY_STORAGE_KEY);
    } catch { /* ignore */ }
    void probeHealth();
    return normalized;
  }

  function showModal(titleText, build) {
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

  function awaitZedSignIn(authorizeUrl) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (ok, val) => {
        if (settled) return;
        settled = true;
        if (ok) resolve(val);
        else reject(val);
      };

      if (configuredProxyUrl) {
        window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
      }

      showModal('Sign in to Zed with GitHub', (body, dialog) => {
        dialog.addEventListener('close', () => done(false, new Error('Zed sign-in cancelled.')), { once: true });

        const err = el('p', { class: 'dialog-error', role: 'status' });
        const proxyInput = el('input', {
          type: 'url',
          placeholder: 'https://gideoncox-zed-proxy.<subdomain>.workers.dev',
          value: configuredProxyUrl,
        });
        const callbackInput = el('input', {
          type: 'text',
          autocomplete: 'off',
          placeholder: 'http://127.0.0.1:1/?user_id=...&access_token=...',
        });

        const openBtn = el('button', {
          type: 'button',
          onclick: () => {
            err.textContent = '';
            try {
              if (proxyInput.value.trim()) setProxyUrl(proxyInput.value);
              window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
            } catch (e) {
              err.textContent = e?.message || 'Invalid proxy URL.';
            }
          },
        }, 'Open zed.dev (GitHub Sign-In) ↗');

        const submitBtn = el('button', { type: 'submit', class: 'zed-btn-primary' }, 'Complete Sign In');

        const form = el('form', {
          onsubmit: event => {
            event.preventDefault();
            err.textContent = '';
            try {
              const pUrl = setProxyUrl(proxyInput.value);
              if (!pUrl) {
                throw new Error('Enter your Cloudflare Worker proxy URL first (see workers/zed-proxy/README.md).');
              }
              const parsed = parseZedCallbackUrl(callbackInput.value);
              done(true, JSON.stringify(parsed));
              dialog.close();
            } catch (e) {
              err.textContent = e?.message || 'Could not complete sign-in.';
            }
          },
        },
        el('p', { class: 'zed-muted' },
          '1. Set your Cloudflare Worker proxy URL (required so Chrome can reach ', el('code', { text: 'cloud.zed.dev' }), ').'),
        el('label', {}, 'Cloudflare Worker Proxy URL', proxyInput),
        el('p', { class: 'zed-muted' },
          '2. Sign in with GitHub on ', el('code', { text: 'zed.dev' }), '. After GitHub redirects to ',
          el('code', { text: 'http://127.0.0.1:1/?user_id=...' }), ' (the browser will show a connection-refused page — that is expected), copy the full URL from that tab’s address bar and paste it below.'),
        el('div', { class: 'zed-inline-row' }, openBtn),
        el('label', {}, 'Redirect callback URL from zed.dev', callbackInput),
        err,
        el('div', { class: 'dialog-actions' },
          el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
          submitBtn));

        body.append(form);
        queueMicrotask(() => (configuredProxyUrl ? callbackInput : proxyInput).focus());
      });
    });
  }

  function awaitOAuthCallback(redirectUri) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (ok, val) => {
        if (settled) return;
        settled = true;
        if (ok) resolve(val);
        else reject(val);
      };

      const providerLabel = redirectUri.includes(':1455')
        ? 'ChatGPT Subscription'
        : redirectUri.includes(':56121')
          ? 'SuperGrok'
          : 'AI Provider';

      showModal(`Complete ${providerLabel} Sign-In`, (body, dialog) => {
        dialog.addEventListener('close', () => done(false, new Error(`${providerLabel} sign-in cancelled.`)), { once: true });

        const err = el('p', { class: 'dialog-error', role: 'status' });
        const proxyInput = el('input', {
          type: 'url',
          placeholder: 'https://gideoncox-zed-proxy.<subdomain>.workers.dev',
          value: configuredProxyUrl,
        });
        const callbackInput = el('input', {
          type: 'text',
          autocomplete: 'off',
          placeholder: `${redirectUri}?code=...&state=...`,
        });
        const submitBtn = el('button', { type: 'submit', class: 'zed-btn-primary' }, 'Complete Sign In');

        const form = el('form', {
          onsubmit: event => {
            event.preventDefault();
            err.textContent = '';
            try {
              const pUrl = setProxyUrl(proxyInput.value);
              if (!pUrl) {
                throw new Error('Enter your Cloudflare Worker proxy URL so Chrome can exchange the OAuth token.');
              }
              const query = parseOAuthQueryFromCallback(callbackInput.value);
              done(true, query);
              dialog.close();
            } catch (e) {
              err.textContent = e?.message || 'Could not parse callback URL.';
            }
          },
        },
        el('p', { class: 'zed-muted' },
          `Finish signing in to ${providerLabel} in the opened browser tab. When it redirects to `,
          el('code', { text: redirectUri }),
          ' (the tab will show a connection-refused page — that is expected), copy the full URL from that tab’s address bar and paste it below.'),
        configuredProxyUrl
          ? null
          : el('label', {}, 'Cloudflare Worker Proxy URL', proxyInput),
        el('label', {}, 'Redirect callback URL', callbackInput),
        err,
        el('div', { class: 'dialog-actions' },
          el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
          submitBtn));

        body.append(form);
        queueMicrotask(() => (configuredProxyUrl ? callbackInput : proxyInput).focus());
      });
    });
  }

  function openProxyConfigDialog() {
    showModal('Cloudflare Auth & Provider Proxy', (body, dialog) => {
      const err = el('p', { class: 'dialog-error', role: 'status' });
      const status = el('p', { class: 'zed-muted' });
      const proxyInput = el('input', {
        type: 'url',
        placeholder: 'https://gideoncox-zed-proxy.<subdomain>.workers.dev',
        value: configuredProxyUrl,
      });
      const saveBtn = el('button', { type: 'submit', class: 'zed-btn-primary' }, 'Save & Test');
      const form = el('form', {
        onsubmit: async event => {
          event.preventDefault();
          err.textContent = '';
          status.textContent = 'Checking worker /health…';
          saveBtn.disabled = true;
          try {
            const pUrl = setProxyUrl(proxyInput.value);
            if (!pUrl) {
              status.textContent = 'Cleared proxy URL.';
              dialog.close();
              return;
            }
            const health = await probeHealth();
            if (!health.ok) throw new Error('Worker did not return { ok: true } from /health.');
            status.textContent = health.githubOAuth
              ? 'Connected (Zed Sign-In, Copilot, ChatGPT, SuperGrok, and 1-click GitHub OAuth ready).'
              : 'Connected (Zed Sign-In, Copilot, ChatGPT, and SuperGrok ready).';
            zed?.show_database_notice?.('Cloudflare auth proxy connected.');
            dialog.close();
          } catch (e) {
            err.textContent = e?.message || 'Could not reach worker.';
            status.textContent = '';
          } finally {
            saveBtn.disabled = false;
          }
        },
      },
      el('p', { class: 'zed-muted' },
        'Deploy ', el('code', { text: 'workers/zed-proxy' }), ' to your Cloudflare account (', el('code', { text: 'npx wrangler deploy' }), ') and paste its URL here to enable Zed GitHub sign-in, Zed Cloud, GitHub Copilot, ChatGPT Subscription, and SuperGrok in Chrome.'),
      el('label', {}, 'Cloudflare Worker URL', proxyInput),
      status,
      err,
      el('div', { class: 'dialog-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        saveBtn));
      body.append(form);
    });
  }

  const api = {
    proxyUrl: () => configuredProxyUrl,
    setProxyUrl,
    githubOAuthAvailable: () => githubOAuthAvailable,
    githubOAuthStartUrl: () => configuredProxyUrl
      ? `${configuredProxyUrl}/github/start?return_to=${encodeURIComponent(`${location.origin}${location.pathname}${location.search}`)}`
      : '',
    rewriteUrl: url => rewriteProxiedUrl(url, configuredProxyUrl),
    awaitZedSignIn,
    awaitOAuthCallback,
    openProxyConfigDialog,
    probeHealth,
  };
  globalThis.zedBrowserAuth = api;
  void probeHealth();
  return api;
}
