const DEFAULT_ALLOWED_ORIGINS = new Set([
  'https://gideoncox.com',
  'https://www.gideoncox.com',
]);

const ALLOWED_UPSTREAM_HOSTS = new Set([
  'zed.dev',
  'cloud.zed.dev',
  'auth.openai.com',
  'chatgpt.com',
  'auth.x.ai',
  'api.x.ai',
  'github.com',
  'api.github.com',
  'api.githubcopilot.com',
  'generativelanguage.googleapis.com',
]);

const STRIP_REQUEST_HEADERS = new Set([
  'host',
  'origin',
  'referer',
  'cookie',
  'connection',
  'content-length',
  'transfer-encoding',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
]);

export function isAllowedOrigin(origin, env = {}) {
  if (!origin || typeof origin !== 'string') return false;
  if (DEFAULT_ALLOWED_ORIGINS.has(origin)) return true;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(origin)) return true;
  const extra = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return extra.includes(origin);
}

export function validateUpstreamUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid target URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS target URLs are allowed.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Target URL must not contain embedded credentials.');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('Target URL must use the default HTTPS port.');
  }
  if (!ALLOWED_UPSTREAM_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Host "${parsed.hostname}" is not allowlisted.`);
  }
  return parsed;
}

function corsHeaders(origin, requestHeaders = '') {
  const headers = new Headers();
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Vary', 'Origin, Access-Control-Request-Headers');
  }
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    requestHeaders || 'Authorization, Content-Type, Accept, X-Api-Key, X-Zed-Version, OpenAI-Beta, ChatGPT-Account-Id, Editor-Version, Editor-Plugin-Version, Copilot-Integration-Id, X-GitHub-Api-Version',
  );
  headers.set('Access-Control-Expose-Headers', '*');
  headers.set('Access-Control-Max-Age', '86400');
  return headers;
}

function jsonResponse(data, status, origin) {
  const headers = corsHeaders(origin);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(data), { status, headers });
}

function validateReturnTo(raw, env) {
  if (!raw) return 'https://gideoncox.com/editor/app/';
  try {
    const parsed = new URL(raw);
    if (!isAllowedOrigin(parsed.origin, env)) return 'https://gideoncox.com/editor/app/';
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return 'https://gideoncox.com/editor/app/';
  }
}

async function handleProxy(request, url, origin, fetcher) {
  const targetRaw = url.searchParams.get('url');
  if (!targetRaw) {
    return jsonResponse({ error: 'Missing ?url= parameter.' }, 400, origin);
  }
  let target;
  try {
    target = validateUpstreamUrl(targetRaw);
  } catch (error) {
    return jsonResponse({ error: error.message }, 403, origin);
  }

  const upstreamHeaders = new Headers();
  for (const [name, value] of request.headers.entries()) {
    const lower = name.toLowerCase();
    if (STRIP_REQUEST_HEADERS.has(lower) || lower.startsWith('cf-') || lower.startsWith('sec-')) {
      continue;
    }
    upstreamHeaders.set(name, value);
  }
  if (!upstreamHeaders.has('user-agent')) {
    upstreamHeaders.set('User-Agent', 'Zed-Browser/1.0');
  }

  const method = request.method.toUpperCase();
  const init = {
    method,
    headers: upstreamHeaders,
    redirect: 'manual',
  };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = request.body;
  }

  const upstream = await fetcher(target.toString(), init);
  const responseHeaders = corsHeaders(origin);
  for (const [name, value] of upstream.headers.entries()) {
    const lower = name.toLowerCase();
    if (lower.startsWith('access-control-') || lower === 'set-cookie' || lower === 'content-encoding' || lower === 'content-length') {
      continue;
    }
    responseHeaders.append(name, value);
  }
  responseHeaders.set('Cache-Control', 'no-store');

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

async function handleGitHubStart(url, env) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return new Response('GitHub OAuth is not configured on this worker.', { status: 501 });
  }
  const returnTo = validateReturnTo(url.searchParams.get('return_to'), env);
  const state = btoa(JSON.stringify({ r: returnTo, n: crypto.randomUUID() }))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const redirectUri = `${url.origin}/github/callback`;
  const authorize = new URL('https://github.com/login/oauth/authorize');
  authorize.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
  authorize.searchParams.set('redirect_uri', redirectUri);
  authorize.searchParams.set('scope', 'repo read:user');
  authorize.searchParams.set('state', state);
  return Response.redirect(authorize.toString(), 302);
}

async function handleGitHubCallback(url, env, fetcher) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return new Response('GitHub OAuth is not configured on this worker.', { status: 501 });
  }
  const code = url.searchParams.get('code');
  const rawState = url.searchParams.get('state') || '';
  let returnTo = 'https://gideoncox.com/editor/app/';
  try {
    const padded = rawState.replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(atob(padded));
    returnTo = validateReturnTo(parsed.r, env);
  } catch { /* fallback to default returnTo */ }

  if (!code) {
    const err = url.searchParams.get('error_description') || url.searchParams.get('error') || 'Missing OAuth code.';
    return Response.redirect(`${returnTo}#gh_error=${encodeURIComponent(err)}`, 302);
  }

  const tokenRes = await fetcher('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'Zed-Browser/1.0',
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${url.origin}/github/callback`,
    }),
  });
  const tokenBody = await tokenRes.json().catch(() => null);
  if (!tokenRes.ok || !tokenBody?.access_token) {
    const err = tokenBody?.error_description || tokenBody?.error || 'GitHub OAuth token exchange failed.';
    return Response.redirect(`${returnTo}#gh_error=${encodeURIComponent(err)}`, 302);
  }
  return Response.redirect(`${returnTo}#gh_token=${encodeURIComponent(tokenBody.access_token)}`, 302);
}

export async function handleRequest(request, env = {}, fetcher = fetch) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin') || '';

  if (request.method === 'OPTIONS') {
    if (origin && !isAllowedOrigin(origin, env)) {
      return new Response('Forbidden origin.', { status: 403 });
    }
    const reqHeaders = request.headers.get('Access-Control-Request-Headers') || '';
    return new Response(null, { status: 204, headers: corsHeaders(origin, reqHeaders) });
  }

  if (url.pathname === '/health') {
    if (origin && !isAllowedOrigin(origin, env)) {
      return new Response('Forbidden origin.', { status: 403 });
    }
    return jsonResponse({
      ok: true,
      githubOAuth: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
    }, 200, origin);
  }

  if (url.pathname === '/github/start') {
    return handleGitHubStart(url, env);
  }

  if (url.pathname === '/github/callback') {
    return handleGitHubCallback(url, env, fetcher);
  }

  if (url.pathname === '/proxy') {
    if (!isAllowedOrigin(origin, env)) {
      return jsonResponse({ error: 'Origin not allowed.' }, 403, '');
    }
    return handleProxy(request, url, origin, fetcher);
  }

  return jsonResponse({ error: 'Not found.' }, 404, isAllowedOrigin(origin, env) ? origin : '');
}

export default {
  fetch(request, env) {
    return handleRequest(request, env, fetch);
  },
};
