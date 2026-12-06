import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccountClient } from '../assets/js/account-client.mjs';
import { createSiteAccount, mergeHop, mergeLma, mergeTyping } from '../assets/js/account-sync.mjs';
import { FrameLibrary } from '../assets/js/frame-library-client.mjs';
import { createAccountServer } from '../server/account-server.mjs';

function cookieFetcher(baseOrigin) {
  const jar = new Map();
  return async (url, options = {}) => {
    const headers = { ...(options.headers || {}) };
    if (jar.size) {
      headers.Cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const res = await fetch(url, { ...options, headers });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const [pair, ...attrs] = raw.split(';').map(s => s.trim());
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const key = pair.slice(0, eq);
      const val = pair.slice(eq + 1);
      if (attrs.some(a => a.toLowerCase() === 'max-age=0') || !val) jar.delete(key);
      else jar.set(key, val);
    }
    return res;
  };
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

async function startTestServer(t, options = {}) {
  const server = createAccountServer({ dbPath: ':memory:', apiPrefix: '/api', ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  t.after(() => new Promise(resolve => server.close(() => { server.store.close(); resolve(); })));
  return { server, origin, api: `${origin}/api` };
}

test('account server registers, authenticates, enforces CSRF, updates profile, rotates sessions, and deletes account', async t => {
  const { origin, api } = await startTestServer(t);
  const fetcherA = cookieFetcher(origin);
  const clientA = new AccountClient({ api: '/api', baseUrl: origin, fetcher: fetcherA });

  assert.equal((await clientA.session()).authenticated, false);

  const created = await clientA.register('tester@example.invalid', 'correct horse battery staple', 'Alex');
  assert.equal(created.authenticated, true);
  assert.equal(created.account.email, 'tester@example.invalid');
  assert.equal(created.account.display_name, 'Alex');
  assert.equal(created.account.verified, true);

  // Duplicate email rejected with 409
  await assert.rejects(() => new AccountClient({ api: '/api', baseUrl: origin, fetcher: cookieFetcher(origin) })
    .register('tester@example.invalid', 'another valid long password'), err => err.status === 409);

  // Missing CSRF header rejected on authenticated route
  const badCsrf = await fetcherA(`${api}/v1/account/profile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ display_name: 'Bad' }),
  });
  assert.equal(badCsrf.status, 401);

  // Update display name
  const renamed = await clientA.updateProfile({ displayName: 'Jordan' });
  assert.equal(renamed.account.display_name, 'Jordan');

  // Second device signs in, then first device changes password -> second session revoked
  const clientB = new AccountClient({ api: '/api', baseUrl: origin, fetcher: cookieFetcher(origin) });
  await clientB.login('tester@example.invalid', 'correct horse battery staple');
  assert.equal((await clientB.session()).authenticated, true);

  await clientA.updateProfile({
    currentPassword: 'correct horse battery staple',
    newPassword: 'brand new passphrase 2026!',
  });
  assert.equal((await clientB.session()).authenticated, false);
  assert.equal((await clientA.session()).authenticated, true);

  // Wrong password rejected on delete without dropping session; valid password deletes account
  await assert.rejects(() => clientA.deleteAccount('wrong password long enough'), err => err.status === 403);
  await clientA.deleteAccount('brand new passphrase 2026!');
  assert.equal(clientA.current.authenticated, false);
  assert.equal((await clientA.session()).authenticated, false);
});

test('account server serves Frame library, license key, and short-lived installer downloads', async t => {
  const { server, origin } = await startTestServer(t);
  const dir = mkdtempSync(join(tmpdir(), 'gc-dl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const payload = Buffer.from('installer-bytes-v1');
  const filePath = join(dir, 'Frame-0.2.10-win.zip');
  writeFileSync(filePath, payload);
  const sha256 = createHash('sha256').update(payload).digest('hex');

  const fetcher = cookieFetcher(origin);
  const client = new AccountClient({ api: '/api', baseUrl: origin, fetcher });
  const reg = await client.register('buyer@example.invalid', 'a very strong test passphrase');

  server.store.addPurchase({
    sessionId: 'cs_test_FramePurchase1234',
    accountId: reg.account.id,
    status: 'active',
    amountMinor: 3000,
    currency: 'USD',
  });
  server.store.addDownload({
    id: 'win-x64',
    target: 'Windows',
    variant: 'x64',
    version: '0.2.10',
    filename: 'Frame-0.2.10-win.zip',
    sha256,
    size: payload.length,
    filePath,
  });

  const lib = new FrameLibrary(client);
  const purchases = await lib.library();
  assert.equal(purchases.length, 1);
  assert.equal(purchases[0].session_id, 'cs_test_FramePurchase1234');
  const licenseJson = JSON.parse(await lib.license('cs_test_FramePurchase1234'));
  assert.match(licenseJson.license_key, /^fr_[a-f0-9]{64}$/);

  const rawDownloads = await client.request('downloads');
  assert.equal(rawDownloads.downloads.length, 1);
  const dlRes = await fetch(rawDownloads.downloads[0].url);
  assert.equal(dlRes.status, 200);
  assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), payload);
});

test('smart merge helpers preserve highest Hop progress and Typing bests', () => {
  const hop = mergeHop(
    { best: 420, campaign: { level: 3, xp: 800, credits: 50, skills: { a: 1 } } },
    { best: 310, campaign: { level: 5, xp: 1200, credits: 90, skills: { a: 1, b: 1 } } },
  );
  assert.equal(hop.best, 420);
  assert.equal(hop.campaign.level, 5);

  const typing = mergeTyping(
    { best: { 'time:30:0:0': { wpm: 112, accuracy: 98 }, 'words:25:0:0': { wpm: 95, accuracy: 97 } }, lessons: {}, options: { seconds: 30 } },
    { best: { 'time:30:0:0': { wpm: 104, accuracy: 99 }, 'time:60:0:0': { wpm: 88, accuracy: 96 } }, lessons: { l1: { wpm: 70, completed: true } }, options: { seconds: 60 } },
  );
  assert.equal(typing.best['time:30:0:0'].wpm, 112);
  assert.equal(typing.best['words:25:0:0'].wpm, 95);
  assert.equal(typing.best['time:60:0:0'].wpm, 88);
  assert.equal(typing.lessons.l1.completed, true);

  const lma = mergeLma(
    { settings: { maxTokens: 256 }, chat: [{ role: 'user', content: 'hi' }], target: { type: 'browser', id: 'agent' } },
    { settings: { maxTokens: 512 }, chat: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }], desktopUrl: 'http://127.0.0.1:8080' },
  );
  assert.equal(lma.settings.maxTokens, 512);
  assert.equal(lma.chat.length, 2);
  assert.equal(lma.target.id, 'agent');
  assert.equal(lma.desktopUrl, 'http://127.0.0.1:8080');
});

test('createSiteAccount syncs preferences, Hop, Typing, LMA, and display name across two devices', async t => {
  const { origin } = await startTestServer(t, { staticDir: new URL('..', import.meta.url).pathname });

  // Device A registers and has local preferences, Hop score, Typing best, and LMA chat.
  const fetcherA = cookieFetcher(origin);
  const clientA = new AccountClient({ api: '/api', baseUrl: origin, fetcher: fetcherA });
  await clientA.register('sync@example.invalid', 'sync test passphrase 123', 'Gideon');

  const storageA = memoryStorage({
    'site-preferences-v1': JSON.stringify({ accent: '#88c9dc', terminalFontSize: 15 }),
    'hop-best': '999',
    'hop-campaign': JSON.stringify({ level: 4, xp: 900, credits: 120 }),
    'typing-progress-v1': JSON.stringify({ best: { 'time:30:0:0': { wpm: 125, accuracy: 99 } }, lessons: {} }),
    'lma.settings.v1': JSON.stringify({ system: 'Be concise.', maxTokens: 512, temperature: 0.4 }),
    'lma.chat.v1': JSON.stringify([{ role: 'user', content: 'ping' }, { role: 'assistant', content: 'pong' }]),
  });
  const accA = createSiteAccount({
    configPath: '/assets/account.json',
    fetcher: fetcherA,
    storage: storageA,
    view: { location: { href: `${origin}/` } },
  });
  await accA.ready;
  assert.equal(accA.authenticated, true);
  assert.equal(accA.account.display_name, 'Gideon');

  // Device B logs into the same account with an empty browser storage.
  const fetcherB = cookieFetcher(origin);
  const clientB = new AccountClient({ api: '/api', baseUrl: origin, fetcher: fetcherB });
  await clientB.login('sync@example.invalid', 'sync test passphrase 123');

  const storageB = memoryStorage();
  const accB = createSiteAccount({
    configPath: '/assets/account.json',
    fetcher: fetcherB,
    storage: storageB,
    view: { location: { href: `${origin}/` } },
  });
  await accB.ready;
  assert.equal(accB.authenticated, true);
  assert.equal(accB.account.display_name, 'Gideon');
  assert.equal(JSON.parse(storageB.getItem('site-preferences-v1')).accent, '#88c9dc');
  assert.equal(storageB.getItem('hop-best'), '999');
  assert.equal(JSON.parse(storageB.getItem('hop-campaign')).level, 4);
  assert.equal(JSON.parse(storageB.getItem('typing-progress-v1')).best['time:30:0:0'].wpm, 125);
  assert.equal(JSON.parse(storageB.getItem('lma.settings.v1')).system, 'Be concise.');
  assert.equal(JSON.parse(storageB.getItem('lma.chat.v1')).length, 2);
});

test('account server supports Sign in with GitHub token and links profile', async t => {
  const { origin } = await startTestServer(t, {
    githubFetcher: async (url, options) => {
      assert.equal(url, 'https://api.github.com/user');
      assert.equal(options.headers.Authorization, 'Bearer ghp_valid_github_token');
      return Response.json({ id: 98765, login: 'Hexadecimall', name: 'Hex', email: 'hex@example.invalid' });
    },
  });
  const fetcher = cookieFetcher(origin);
  const client = new AccountClient({ api: '/api', baseUrl: origin, fetcher });
  const session = await client.loginWithGitHubToken('ghp_valid_github_token');
  assert.equal(session.authenticated, true);
  assert.equal(session.account.display_name, 'Hex');
  assert.equal(session.account.github_login, 'Hexadecimall');
  assert.equal(session.account.verified, true);
  assert.equal((await client.session()).account.github_login, 'Hexadecimall');
});
