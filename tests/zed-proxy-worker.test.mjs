import test from 'node:test';
import assert from 'node:assert/strict';

import {
  handleRequest,
  isAllowedOrigin,
  validateUpstreamUrl,
} from '../workers/zed-proxy/src/worker.js';
import {
  normalizeProxyUrl,
  shouldProxyUrl,
  rewriteProxiedUrl,
  parseZedCallbackUrl,
  parseOAuthQueryFromCallback,
  consumeGitHubHashFragment,
} from '../assets/js/zed/browser-auth.js';

test('Cloudflare Worker validates origins and allowlisted upstream hosts strictly', async () => {
  assert.equal(isAllowedOrigin('https://gideoncox.com'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:8767'), true);
  assert.equal(isAllowedOrigin('https://evil.example'), false);

  assert.equal(validateUpstreamUrl('https://cloud.zed.dev/client/users/me').hostname, 'cloud.zed.dev');
  assert.equal(validateUpstreamUrl('https://chatgpt.com/backend-api/models').hostname, 'chatgpt.com');
  assert.equal(validateUpstreamUrl('https://auth.x.ai/oauth2/token').hostname, 'auth.x.ai');
  assert.equal(validateUpstreamUrl('https://github.com/login/device/code').hostname, 'github.com');

  assert.throws(() => validateUpstreamUrl('http://cloud.zed.dev/test'), /HTTPS/);
  assert.throws(() => validateUpstreamUrl('https://example.com/secret'), /not allowlisted/);
  assert.throws(() => validateUpstreamUrl('https://user:pass@cloud.zed.dev/test'), /credentials/);
});

test('Cloudflare Worker proxies allowlisted requests with CORS and handles health + GitHub OAuth', async () => {
  const seen = [];
  const fetcher = async (url, init) => {
    seen.push({ url, init });
    if (url === 'https://cloud.zed.dev/client/users/me') {
      return new Response(JSON.stringify({ login: 'Hexadecimall' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'secret=1' },
      });
    }
    if (url === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'tok-abc-123' });
    }
    throw new Error(`Unexpected upstream URL: ${url}`);
  };

  // Preflight
  const preflight = await handleRequest(new Request('https://auth.gideoncox.com/proxy', {
    method: 'OPTIONS',
    headers: { Origin: 'https://gideoncox.com', 'Access-Control-Request-Headers': 'Authorization, Content-Type' },
  }), {}, fetcher);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://gideoncox.com');

  // Health
  const health = await handleRequest(new Request('https://auth.gideoncox.com/health', {
    headers: { Origin: 'https://gideoncox.com' },
  }), { GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'csec' }, fetcher);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, githubOAuth: true });

  // Rejected origin
  const blocked = await handleRequest(new Request('https://auth.gideoncox.com/proxy?url=https%3A%2F%2Fcloud.zed.dev%2Fclient%2Fusers%2Fme', {
    headers: { Origin: 'https://evil.example' },
  }), {}, fetcher);
  assert.equal(blocked.status, 403);

  // Allowed proxy request strips Origin/Cookie and strips upstream Set-Cookie
  const proxied = await handleRequest(new Request('https://auth.gideoncox.com/proxy?url=https%3A%2F%2Fcloud.zed.dev%2Fclient%2Fusers%2Fme', {
    headers: {
      Origin: 'https://gideoncox.com',
      Authorization: 'Bearer test-token',
      Cookie: 'private=1',
    },
  }), {}, fetcher);
  assert.equal(proxied.status, 200);
  assert.equal(proxied.headers.get('Access-Control-Allow-Origin'), 'https://gideoncox.com');
  assert.equal(proxied.headers.get('Set-Cookie'), null);
  assert.deepEqual(await proxied.json(), { login: 'Hexadecimall' });
  assert.equal(seen[0].init.headers.get('origin'), null);
  assert.equal(seen[0].init.headers.get('cookie'), null);
  assert.equal(seen[0].init.headers.get('authorization'), 'Bearer test-token');

  // GitHub OAuth start & callback
  const env = { GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'csec' };
  const start = await handleRequest(new Request('https://auth.gideoncox.com/github/start?return_to=https%3A%2F%2Fgideoncox.com%2Feditor%2Fapp%2F'), env, fetcher);
  assert.equal(start.status, 302);
  const startLoc = new URL(start.headers.get('Location'));
  assert.equal(startLoc.origin, 'https://github.com');
  const state = startLoc.searchParams.get('state');

  const cb = await handleRequest(new Request(`https://auth.gideoncox.com/github/callback?code=code123&state=${encodeURIComponent(state)}`), env, fetcher);
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('Location'), 'https://gideoncox.com/editor/app/#gh_token=tok-abc-123');
});

test('browser-auth helpers normalize proxy URL, rewrite CORS-blocked hosts, and parse OAuth callbacks', () => {
  assert.equal(normalizeProxyUrl('https://auth.gideoncox.com/'), 'https://auth.gideoncox.com');
  assert.equal(normalizeProxyUrl('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
  assert.throws(() => normalizeProxyUrl('http://auth.gideoncox.com'), /HTTPS/);

  assert.equal(shouldProxyUrl('https://cloud.zed.dev/models'), true);
  assert.equal(shouldProxyUrl('https://chatgpt.com/backend-api/models'), true);
  assert.equal(shouldProxyUrl('https://api.openai.com/v1/models'), false);
  assert.equal(
    rewriteProxiedUrl('https://cloud.zed.dev/models', 'https://auth.gideoncox.com'),
    'https://auth.gideoncox.com/proxy?url=https%3A%2F%2Fcloud.zed.dev%2Fmodels',
  );
  assert.equal(
    rewriteProxiedUrl('https://api.openai.com/v1/models', 'https://auth.gideoncox.com'),
    'https://api.openai.com/v1/models',
  );

  assert.deepEqual(
    parseZedCallbackUrl('http://127.0.0.1:1/?user_id=42&access_token=enc-tok'),
    { user_id: '42', access_token: 'enc-tok' },
  );
  assert.throws(() => parseZedCallbackUrl('http://127.0.0.1:1/'), /missing user_id/);

  assert.equal(
    parseOAuthQueryFromCallback('http://localhost:1455/auth/callback?code=abc&state=xyz'),
    'code=abc&state=xyz',
  );

  let replacedUrl = null;
  const parsedHash = consumeGitHubHashFragment(
    { hash: '#gh_token=my-tok', pathname: '/editor/app/', search: '' },
    { replaceState: (_s, _t, u) => { replacedUrl = u; } },
  );
  assert.deepEqual(parsedHash, { token: 'my-tok', error: '' });
  assert.equal(replacedUrl, '/editor/app/');
});
