#!/usr/bin/env node
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const COOKIE_NAME = 'gc_session';
const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
const ACTION_TTL_SEC = 60 * 60;
const DOWNLOAD_TTL_SEC = 90;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_NAMESPACE_BYTES = 256 * 1024;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const SESSION_ID_RE = /^cs_(?:live|test)_[A-Za-z0-9]{8,240}$/;
export const SYNC_NAMESPACES = Object.freeze(['preferences', 'hop', 'typing', 'lma', 'zed', 'doodle']);
const NAMESPACE_SET = new Set(SYNC_NAMESPACES);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.gz': 'application/gzip',
  '.sh': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
};

const sha256Hex = value => createHash('sha256').update(value).digest('hex');

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function cleanDisplayName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
}

export function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return null;
  return email;
}

export function validPassword(value) {
  return typeof value === 'string' && value.length >= 15 && value.length <= 256 && value.trim().length > 0;
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64);
  return `scrypt:${salt}:${derived.toString('hex')}`;
}

const DUMMY_SALT = '00000000000000000000000000000000';
async function verifyPassword(password, stored) {
  const parts = typeof stored === 'string' ? stored.split(':') : [];
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    await scryptAsync(password || 'dummy', DUMMY_SALT, 64);
    return false;
  }
  const derived = await scryptAsync(password, parts[1], 64);
  const expected = Buffer.from(parts[2], 'hex');
  return expected.length === derived.length && timingSafeEqual(derived, expected);
}

function parseCookies(header) {
  const cookies = new Map();
  if (typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) cookies.set(key, val);
  }
  return cookies;
}

function sessionCookie(token, { secure = false, maxAge = SESSION_TTL_SEC } = {}) {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function createAccountStore(dbPath = ':memory:', { requireVerification = false, now = () => Math.floor(Date.now() / 1000) } = {}) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      verified INTEGER NOT NULL DEFAULT 1,
      github_id TEXT UNIQUE,
      github_login TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      csrf_token TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id);
    CREATE TABLE IF NOT EXISTS action_tokens (
      token_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS account_data (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      namespace TEXT NOT NULL,
      payload TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, namespace)
    );
    CREATE TABLE IF NOT EXISTS purchases (
      session_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'paid',
      status TEXT NOT NULL DEFAULT 'active',
      amount_minor INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      license_key TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS downloads (
      id TEXT PRIMARY KEY,
      target TEXT NOT NULL,
      variant TEXT NOT NULL,
      version TEXT NOT NULL,
      filename TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      file_path TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS download_grants (
      token_hash TEXT PRIMARY KEY,
      download_id TEXT NOT NULL REFERENCES downloads(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
  `);

  const cols = db.prepare('PRAGMA table_info(accounts)').all().map(c => c.name);
  if (!cols.includes('github_id')) db.exec("ALTER TABLE accounts ADD COLUMN github_id TEXT");
  if (!cols.includes('github_login')) db.exec("ALTER TABLE accounts ADD COLUMN github_login TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_github_id ON accounts(github_id) WHERE github_id IS NOT NULL');

  const q = {
    accountByEmail: db.prepare('SELECT * FROM accounts WHERE email = ?'),
    accountById: db.prepare('SELECT * FROM accounts WHERE id = ?'),
    accountByGithubId: db.prepare('SELECT * FROM accounts WHERE github_id = ?'),
    insertAccount: db.prepare('INSERT INTO accounts (id, email, display_name, password_hash, verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    insertGithubAccount: db.prepare('INSERT INTO accounts (id, email, display_name, password_hash, verified, github_id, github_login, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)'),
    linkGithub: db.prepare('UPDATE accounts SET github_id = ?, github_login = ?, updated_at = ? WHERE id = ?'),
    updateProfile: db.prepare('UPDATE accounts SET display_name = ?, updated_at = ? WHERE id = ?'),
    updatePassword: db.prepare('UPDATE accounts SET password_hash = ?, updated_at = ? WHERE id = ?'),
    verifyAccount: db.prepare('UPDATE accounts SET verified = 1, updated_at = ? WHERE id = ?'),
    deleteAccount: db.prepare('DELETE FROM accounts WHERE id = ?'),
    insertSession: db.prepare('INSERT INTO sessions (token_hash, account_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'),
    sessionByHash: db.prepare(`
      SELECT s.token_hash, s.account_id, s.csrf_token, s.expires_at,
             a.id, a.email, a.display_name, a.verified, a.github_login
      FROM sessions s
      JOIN accounts a ON a.id = s.account_id
      WHERE s.token_hash = ?
    `),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    deleteOtherSessions: db.prepare('DELETE FROM sessions WHERE account_id = ? AND token_hash != ?'),
    deleteAccountSessions: db.prepare('DELETE FROM sessions WHERE account_id = ?'),
    pruneSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    insertActionToken: db.prepare('INSERT INTO action_tokens (token_hash, account_id, action, expires_at) VALUES (?, ?, ?, ?)'),
    actionTokenByHash: db.prepare('SELECT * FROM action_tokens WHERE token_hash = ? AND action = ?'),
    deleteActionToken: db.prepare('DELETE FROM action_tokens WHERE token_hash = ?'),
    syncList: db.prepare('SELECT namespace, payload, revision, updated_at FROM account_data WHERE account_id = ?'),
    syncGet: db.prepare('SELECT namespace, payload, revision, updated_at FROM account_data WHERE account_id = ? AND namespace = ?'),
    syncUpsert: db.prepare(`
      INSERT INTO account_data (account_id, namespace, payload, revision, updated_at)
      VALUES (?, ?, ?, 1, ?)
      ON CONFLICT(account_id, namespace) DO UPDATE SET
        payload = excluded.payload,
        revision = account_data.revision + 1,
        updated_at = excluded.updated_at
    `),
    purchasesByAccount: db.prepare('SELECT session_id, kind, status, amount_minor, currency FROM purchases WHERE account_id = ? ORDER BY created_at DESC LIMIT 1000'),
    purchaseByKey: db.prepare('SELECT * FROM purchases WHERE account_id = ? AND session_id = ?'),
    insertPurchase: db.prepare('INSERT INTO purchases (session_id, account_id, kind, status, amount_minor, currency, license_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    allDownloads: db.prepare('SELECT * FROM downloads LIMIT 64'),
    insertDownload: db.prepare('INSERT INTO downloads (id, target, variant, version, filename, sha256, size, file_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    insertGrant: db.prepare('INSERT INTO download_grants (token_hash, download_id, expires_at) VALUES (?, ?, ?)'),
    grantByHash: db.prepare(`
      SELECT g.expires_at, d.filename, d.file_path, d.size, d.sha256
      FROM download_grants g
      JOIN downloads d ON d.id = g.download_id
      WHERE g.token_hash = ?
    `),
    pruneGrants: db.prepare('DELETE FROM download_grants WHERE expires_at <= ?'),
  };

  function formatSession(row) {
    return {
      authenticated: true,
      account: {
        id: row.id,
        email: row.email,
        display_name: row.display_name || '',
        github_login: row.github_login || '',
        verified: Boolean(row.verified),
      },
      csrf_token: row.csrf_token,
    };
  }

  function createSessionFor(accountId) {
    const ts = now();
    q.pruneSessions.run(ts);
    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = sha256Hex(rawToken);
    const csrfToken = randomBytes(32).toString('hex');
    q.insertSession.run(tokenHash, accountId, csrfToken, ts, ts + SESSION_TTL_SEC);
    const account = q.accountById.get(accountId);
    return {
      rawToken,
      session: formatSession({ ...account, csrf_token: csrfToken }),
    };
  }

  return {
    db,
    requireVerification,
    now,
    close() { db.close(); },

    getSession(rawToken) {
      if (!rawToken || !HEX64_RE.test(rawToken)) return null;
      const hash = sha256Hex(rawToken);
      const row = q.sessionByHash.get(hash);
      if (!row) return null;
      if (row.expires_at <= now()) {
        q.deleteSession.run(hash);
        return null;
      }
      return { tokenHash: hash, row, session: formatSession(row) };
    },

    async register({ email, password, displayName = '' }) {
      const normalized = normalizeEmail(email);
      if (!normalized || !validPassword(password)) return { status: 400, error: 'invalid_input' };
      const existing = q.accountByEmail.get(normalized);
      if (existing) return { status: 409, error: 'conflict' };
      const id = `ac_${randomBytes(32).toString('hex')}`;
      const name = cleanDisplayName(displayName);
      const hash = await hashPassword(password);
      const ts = now();
      const verified = requireVerification ? 0 : 1;
      q.insertAccount.run(id, normalized, name, hash, verified, ts, ts);
      let verificationToken = null;
      if (requireVerification) {
        verificationToken = randomBytes(32).toString('hex');
        q.insertActionToken.run(sha256Hex(verificationToken), id, 'verify', ts + ACTION_TTL_SEC);
      }
      const { rawToken, session } = createSessionFor(id);
      return { status: 200, rawToken, session, verificationToken };
    },

    async login({ email, password }) {
      const normalized = normalizeEmail(email);
      if (!normalized || !validPassword(password)) return { status: 400, error: 'invalid_input' };
      const account = q.accountByEmail.get(normalized);
      const ok = await verifyPassword(password, account?.password_hash ?? null);
      if (!account || !ok) return { status: 401, error: 'invalid_credentials' };
      const { rawToken, session } = createSessionFor(account.id);
      return { status: 200, rawToken, session };
    },

    logout(rawToken) {
      if (rawToken && HEX64_RE.test(rawToken)) q.deleteSession.run(sha256Hex(rawToken));
    },

    async signInWithGitHubProfile({ githubId, login, name = '', email = '' }, linkAccountId = null) {
      const ghId = String(githubId ?? '').trim();
      const ghLogin = cleanDisplayName(String(login ?? '').replace(/[^A-Za-z0-9-]/g, ''));
      if (!ghId || !ghLogin) return { status: 400, error: 'invalid_github_profile' };
      const ts = now();

      let account = q.accountByGithubId.get(ghId);
      if (linkAccountId && (!account || account.id === linkAccountId)) {
        q.linkGithub.run(ghId, ghLogin, ts, linkAccountId);
        account = q.accountById.get(linkAccountId);
      } else if (!account) {
        const normalized = normalizeEmail(email) || `${ghLogin.toLowerCase()}@users.noreply.github.com`;
        const byEmail = q.accountByEmail.get(normalized);
        if (byEmail && !byEmail.github_id) {
          q.linkGithub.run(ghId, ghLogin, ts, byEmail.id);
          account = q.accountById.get(byEmail.id);
        } else {
          const id = `ac_${randomBytes(32).toString('hex')}`;
          const finalEmail = byEmail ? `${ghLogin.toLowerCase()}+${ghId}@users.noreply.github.com` : normalized;
          const displayName = cleanDisplayName(name || ghLogin);
          const randomSecret = await hashPassword(randomBytes(32).toString('hex'));
          q.insertGithubAccount.run(id, finalEmail, displayName, randomSecret, ghId, ghLogin, ts, ts);
          account = q.accountById.get(id);
        }
      }
      const { rawToken, session } = createSessionFor(account.id);
      return { status: 200, rawToken, session };
    },

    async updateProfile(accountId, currentTokenHash, { display_name, current_password, new_password }) {
      const account = q.accountById.get(accountId);
      if (!account) return { status: 401, error: 'not_found' };
      const ts = now();
      if (display_name !== undefined) {
        if (typeof display_name !== 'string' || display_name.length > 64) return { status: 400, error: 'invalid_name' };
        q.updateProfile.run(cleanDisplayName(display_name), ts, accountId);
      }
      if (new_password !== undefined) {
        if (!validPassword(current_password) || !validPassword(new_password)) return { status: 400, error: 'invalid_password' };
        const ok = await verifyPassword(current_password, account.password_hash);
        if (!ok) return { status: 403, error: 'wrong_password' };
        const hash = await hashPassword(new_password);
        q.updatePassword.run(hash, ts, accountId);
        if (currentTokenHash) q.deleteOtherSessions.run(accountId, currentTokenHash);
      }
      const updated = q.accountById.get(accountId);
      return {
        status: 200,
        account: {
          id: updated.id,
          email: updated.email,
          display_name: updated.display_name || '',
          verified: Boolean(updated.verified),
        },
      };
    },

    async deleteAccount(accountId, password) {
      const account = q.accountById.get(accountId);
      if (!account) return { status: 401, error: 'not_found' };
      if (!validPassword(password)) return { status: 400, error: 'invalid_password' };
      const ok = await verifyPassword(password, account.password_hash);
      if (!ok) return { status: 403, error: 'wrong_password' };
      q.deleteAccount.run(accountId);
      return { status: 200 };
    },

    createActionToken(email, action) {
      const normalized = normalizeEmail(email);
      if (!normalized) return null;
      const account = q.accountByEmail.get(normalized);
      if (!account) return null;
      const token = randomBytes(32).toString('hex');
      q.insertActionToken.run(sha256Hex(token), account.id, action, now() + ACTION_TTL_SEC);
      return token;
    },

    verifyToken(token) {
      if (!HEX64_RE.test(token ?? '')) return { status: 400, error: 'invalid_token' };
      const hash = sha256Hex(token);
      const row = q.actionTokenByHash.get(hash, 'verify');
      if (!row || row.expires_at <= now()) {
        if (row) q.deleteActionToken.run(hash);
        return { status: 400, error: 'invalid_token' };
      }
      q.verifyAccount.run(now(), row.account_id);
      q.deleteActionToken.run(hash);
      return { status: 200 };
    },

    async resetPassword(token, password) {
      if (!HEX64_RE.test(token ?? '') || !validPassword(password)) return { status: 400, error: 'invalid_input' };
      const hash = sha256Hex(token);
      const row = q.actionTokenByHash.get(hash, 'reset');
      if (!row || row.expires_at <= now()) {
        if (row) q.deleteActionToken.run(hash);
        return { status: 400, error: 'invalid_token' };
      }
      const pwHash = await hashPassword(password);
      q.updatePassword.run(pwHash, now(), row.account_id);
      q.deleteActionToken.run(hash);
      q.deleteAccountSessions.run(row.account_id);
      return { status: 200 };
    },

    syncRead(accountId, namespaces) {
      const rows = q.syncList.all(accountId);
      const allow = Array.isArray(namespaces) && namespaces.length
        ? new Set(namespaces.filter(ns => NAMESPACE_SET.has(ns)))
        : NAMESPACE_SET;
      const data = {};
      const revisions = {};
      const updated_at = {};
      for (const row of rows) {
        if (!allow.has(row.namespace)) continue;
        try {
          data[row.namespace] = JSON.parse(row.payload);
          revisions[row.namespace] = row.revision;
          updated_at[row.namespace] = row.updated_at;
        } catch { /* skip corrupt row */ }
      }
      return { data, revisions, updated_at };
    },

    syncWrite(accountId, updates) {
      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        return { status: 400, error: 'invalid_updates' };
      }
      const entries = Object.entries(updates);
      if (entries.length > SYNC_NAMESPACES.length) return { status: 400, error: 'too_many_namespaces' };
      const ts = now();
      const updated = [];
      for (const [namespace, value] of entries) {
        if (!NAMESPACE_SET.has(namespace)) return { status: 400, error: 'unknown_namespace' };
        const serialized = JSON.stringify(value);
        if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_NAMESPACE_BYTES) {
          return { status: 400, error: 'payload_too_large' };
        }
        q.syncUpsert.run(accountId, namespace, serialized, ts);
        updated.push(namespace);
      }
      return { status: 200, updated, ...this.syncRead(accountId, updated) };
    },

    addPurchase({ sessionId, accountId, kind = 'paid', status = 'active', amountMinor = 3000, currency = 'USD', licenseKey = `fr_${randomBytes(32).toString('hex')}` }) {
      q.insertPurchase.run(sessionId, accountId, kind, status, amountMinor, currency, licenseKey, now());
    },

    addDownload({ id, target, variant, version, filename, sha256, size, filePath }) {
      q.insertDownload.run(id, target, variant, version, filename, sha256, size, filePath);
    },

    getLibrary(accountId) {
      return q.purchasesByAccount.all(accountId).map(row => ({
        session_id: row.session_id,
        kind: row.kind,
        status: row.status,
        amountMinor: row.amount_minor,
        currency: row.currency,
      }));
    },

    getLicense(accountId, sessionId) {
      if (!SESSION_ID_RE.test(sessionId ?? '')) return { status: 400, error: 'invalid_session' };
      const row = q.purchaseByKey.get(accountId, sessionId);
      if (!row) return { status: 404, error: 'not_found' };
      if (row.status === 'pending') return { status: 409, error: 'pending' };
      if (row.status !== 'active') return { status: 403, error: 'revoked' };
      return { status: 200, version: 1, license_key: row.license_key };
    },

    getDownloads(accountId, baseUrl) {
      const purchases = q.purchasesByAccount.all(accountId);
      if (!purchases.some(row => row.status === 'active')) return [];
      const ts = now();
      q.pruneGrants.run(ts);
      const expiresAt = ts + DOWNLOAD_TTL_SEC;
      const prefix = baseUrl.replace(/\/$/, '') + '/v1/download/';
      return q.allDownloads.all().map(row => {
        const token = randomBytes(32).toString('hex');
        q.insertGrant.run(sha256Hex(token), row.id, expiresAt);
        return {
          target: row.target,
          variant: row.variant,
          version: row.version,
          filename: row.filename,
          sha256: row.sha256,
          size: row.size,
          expires_at: expiresAt,
          url: prefix + token,
        };
      });
    },

    consumeDownloadGrant(token) {
      if (!HEX64_RE.test(token ?? '')) return null;
      const row = q.grantByHash.get(sha256Hex(token));
      if (!row || row.expires_at <= now()) return null;
      return row;
    },
  };
}

function readJsonBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolveBody({}); return; }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('Invalid JSON object'), { status: 400 }));
          return;
        }
        resolveBody(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function serveStatic(req, res, staticRoot, pathname, apiPrefix) {
  if (pathname === '/assets/account.json') {
    sendJson(res, 200, { enabled: true, apiBaseUrl: apiPrefix });
    return true;
  }
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch {
    res.writeHead(400); res.end('Bad request'); return true;
  }
  if (decoded.includes('\0')) {
    res.writeHead(400); res.end('Bad request'); return true;
  }
  const rel = decoded.endsWith('/') ? decoded + 'index.html' : decoded;
  const full = resolve(staticRoot, '.' + normalize('/' + rel));
  const rootPrefix = resolve(staticRoot) + '/';
  if (full !== resolve(staticRoot) && !full.startsWith(rootPrefix)) {
    res.writeHead(403); res.end('Forbidden'); return true;
  }
  let target = full;
  if (existsSync(target) && statSync(target).isDirectory()) {
    res.writeHead(301, { Location: pathname + '/' });
    res.end();
    return true;
  }
  if (!existsSync(target)) return false;
  const ext = extname(target).toLowerCase();
  const headers = {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
  };
  if (pathname.startsWith('/editor/')) {
    headers['Cross-Origin-Opener-Policy'] = 'same-origin';
    headers['Cross-Origin-Embedder-Policy'] = 'require-corp';
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return true; }
  createReadStream(target).pipe(res);
  return true;
}

export function createAccountHandler(store, {
  staticDir = null,
  allowedOrigins = [],
  apiPrefix = '/api',
  secureCookies = false,
  rateLimitMax = 30,
  rateLimitWindowMs = 60_000,
  githubFetcher = (...args) => globalThis.fetch(...args),
  githubClientId = process.env.GITHUB_CLIENT_ID || '',
  githubClientSecret = process.env.GITHUB_CLIENT_SECRET || '',
} = {}) {
  const origins = new Set(allowedOrigins.filter(Boolean));
  const rateBuckets = new Map();
  const normalizedPrefix = apiPrefix === '/' ? '' : apiPrefix.replace(/\/$/, '');

  function checkRate(ip) {
    const nowMs = Date.now();
    const bucket = rateBuckets.get(ip) ?? [];
    const recent = bucket.filter(ts => nowMs - ts < rateLimitWindowMs);
    if (recent.length >= rateLimitMax) {
      rateBuckets.set(ip, recent);
      return false;
    }
    recent.push(nowMs);
    rateBuckets.set(ip, recent);
    return true;
  }

  function corsHeaders(req) {
    const origin = req.headers.origin;
    if (!origin || !origins.has(origin)) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': 'Content-Type, X-Site-CSRF',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      Vary: 'Origin',
    };
  }

  function stripPrefix(pathname) {
    if (normalizedPrefix && pathname.startsWith(normalizedPrefix + '/v1/')) {
      return pathname.slice(normalizedPrefix.length);
    }
    if (pathname.startsWith('/v1/')) return pathname;
    return null;
  }

  return async function handle(req, res) {
    const host = req.headers.host || '127.0.0.1';
    const proto = req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted ? 'https' : 'http';
    const url = new URL(req.url || '/', `${proto}://${host}`);
    const cors = corsHeaders(req);
    const isSecure = secureCookies || proto === 'https';

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    const apiPath = stripPrefix(url.pathname);
    if (apiPath) {
      if (req.method === 'GET' && apiPath === '/v1/health') {
        sendJson(res, 200, { ok: true, github_oauth: Boolean(githubClientId && githubClientSecret) }, cors);
        return;
      }

      if (req.method === 'GET' && apiPath === '/v1/account/github/start') {
        if (!githubClientId || !githubClientSecret) {
          sendJson(res, 501, { error: 'GitHub OAuth is not configured on this server; use token sign-in.' }, cors);
          return;
        }
        const state = randomBytes(24).toString('hex');
        const redirectUri = `${proto}://${host}${normalizedPrefix}/v1/account/github/callback`;
        const authUrl = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(githubClientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=read:user%20repo&state=${state}`;
        res.writeHead(302, {
          Location: authUrl,
          'Set-Cookie': `gc_gh_state=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${isSecure ? '; Secure' : ''}`,
        });
        res.end();
        return;
      }

      if (req.method === 'GET' && apiPath === '/v1/account/github/callback') {
        const code = url.searchParams.get('code') || '';
        const state = url.searchParams.get('state') || '';
        const cookies = parseCookies(req.headers.cookie);
        if (!githubClientId || !githubClientSecret || !code || !state || !safeEqualHex(state, cookies.get('gc_gh_state') || '')) {
          res.writeHead(302, { Location: '/account/' });
          res.end();
          return;
        }
        try {
          const tokenRes = await githubFetcher('https://github.com/login/oauth/access_token', {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({ client_id: githubClientId, client_secret: githubClientSecret, code }),
          });
          const tokenData = await tokenRes.json();
          if (!tokenData?.access_token) throw new Error('No access token');
          const userRes = await githubFetcher('https://api.github.com/user', {
            headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
          });
          const profile = await userRes.json();
          const active = store.getSession(cookies.get(COOKIE_NAME) || '');
          const result = await store.signInWithGitHubProfile({
            githubId: profile.id, login: profile.login, name: profile.name || '', email: profile.email || '',
          }, active?.row.id ?? null);
          if (result.status !== 200) throw new Error('Sign-in failed');
          res.writeHead(302, {
            Location: '/account/',
            'Set-Cookie': [
              sessionCookie(result.rawToken, { secure: isSecure }),
              `gc_gh_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isSecure ? '; Secure' : ''}`,
            ],
          });
          res.end();
        } catch {
          res.writeHead(302, { Location: '/account/' });
          res.end();
        }
        return;
      }

      if (req.method === 'GET' && apiPath.startsWith('/v1/download/')) {
        const token = apiPath.slice('/v1/download/'.length);
        const grant = store.consumeDownloadGrant(token);
        if (!grant || !existsSync(grant.file_path)) {
          sendJson(res, 404, { error: 'Download expired or unavailable.' }, cors);
          return;
        }
        res.writeHead(200, {
          ...cors,
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${grant.filename.replace(/"/g, '')}"`,
          'Content-Length': String(grant.size),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        createReadStream(grant.file_path).pipe(res);
        return;
      }

      if (req.method !== 'POST' || !apiPath.startsWith('/v1/account/')) {
        sendJson(res, 404, { error: 'Not found.' }, cors);
        return;
      }

      const op = apiPath.slice('/v1/account/'.length);
      const ip = req.socket?.remoteAddress || 'local';
      if (['login', 'register', 'forgot-password', 'reset-password'].includes(op) && !checkRate(ip)) {
        sendJson(res, 429, { error: 'Too many requests.' }, cors);
        return;
      }

      let body;
      try { body = await readJsonBody(req); }
      catch (err) {
        sendJson(res, err.status || 400, { error: err.message }, cors);
        return;
      }

      const cookies = parseCookies(req.headers.cookie);
      const rawToken = cookies.get(COOKIE_NAME) || '';
      const active = store.getSession(rawToken);

      if (op === 'session') {
        if (!active) { sendJson(res, 200, { authenticated: false }, cors); return; }
        sendJson(res, 200, active.session, cors);
        return;
      }

      if (op === 'register') {
        const result = await store.register({
          email: body.email,
          password: body.password,
          displayName: body.display_name ?? '',
        });
        if (result.status !== 200) {
          sendJson(res, result.status, { error: result.error }, cors);
          return;
        }
        sendJson(res, 200, result.session, {
          ...cors,
          'Set-Cookie': sessionCookie(result.rawToken, { secure: isSecure }),
        });
        return;
      }

      if (op === 'login') {
        const result = await store.login({ email: body.email, password: body.password });
        if (result.status !== 200) {
          sendJson(res, result.status, { error: result.error }, cors);
          return;
        }
        sendJson(res, 200, result.session, {
          ...cors,
          'Set-Cookie': sessionCookie(result.rawToken, { secure: isSecure }),
        });
        return;
      }

      if (op === 'github/token') {
        const ghToken = typeof body.token === 'string' ? body.token.trim() : '';
        if (!ghToken || ghToken.length < 10 || /\s/.test(ghToken)) {
          sendJson(res, 400, { error: 'invalid_token' }, cors);
          return;
        }
        let profile;
        try {
          const ghRes = await githubFetcher('https://api.github.com/user', {
            headers: {
              Authorization: `Bearer ${ghToken}`,
              Accept: 'application/vnd.github+json',
              'X-GitHub-Api-Version': '2022-11-28',
              'User-Agent': 'gideoncox-account-server',
            },
            signal: AbortSignal.timeout(10_000),
          });
          if (!ghRes.ok) { sendJson(res, 401, { error: 'invalid_github_token' }, cors); return; }
          profile = await ghRes.json();
        } catch {
          sendJson(res, 502, { error: 'github_unreachable' }, cors);
          return;
        }
        const result = await store.signInWithGitHubProfile({
          githubId: profile?.id,
          login: profile?.login,
          name: profile?.name || '',
          email: profile?.email || '',
        }, active?.row.id ?? null);
        if (result.status !== 200) {
          sendJson(res, result.status, { error: result.error }, cors);
          return;
        }
        sendJson(res, 200, result.session, {
          ...cors,
          'Set-Cookie': sessionCookie(result.rawToken, { secure: isSecure }),
        });
        return;
      }

      if (op === 'verify') {
        const result = store.verifyToken(body.token);
        sendJson(res, result.status, result.status === 200 ? { ok: true } : { error: result.error }, cors);
        return;
      }

      if (op === 'forgot-password') {
        // Always respond generically without revealing whether an email exists.
        if (!normalizeEmail(body.email)) { sendJson(res, 400, { error: 'invalid_email' }, cors); return; }
        store.createActionToken(body.email, 'reset');
        sendJson(res, 200, { ok: true }, cors);
        return;
      }

      if (op === 'reset-password') {
        const result = await store.resetPassword(body.token, body.password);
        sendJson(res, result.status, result.status === 200 ? { ok: true } : { error: result.error }, cors);
        return;
      }

      // All remaining routes require an active session and matching CSRF token.
      const csrfHeader = req.headers['x-site-csrf'];
      if (!active || !safeEqualHex(String(csrfHeader ?? ''), active.row.csrf_token)) {
        sendJson(res, 401, { error: 'unauthorized' }, cors);
        return;
      }

      if (op === 'logout') {
        store.logout(rawToken);
        sendJson(res, 200, { ok: true }, {
          ...cors,
          'Set-Cookie': sessionCookie('', { secure: isSecure, maxAge: 0 }),
        });
        return;
      }

      if (op === 'resend-verification') {
        if (!active.row.verified) store.createActionToken(active.row.email, 'verify');
        sendJson(res, 200, { ok: true }, cors);
        return;
      }

      if (op === 'profile') {
        const result = await store.updateProfile(active.row.id, active.tokenHash, body);
        if (result.status !== 200) {
          sendJson(res, result.status, { error: result.error }, cors);
          return;
        }
        sendJson(res, 200, {
          authenticated: true,
          account: result.account,
          csrf_token: active.row.csrf_token,
        }, cors);
        return;
      }

      if (op === 'sync') {
        if (body.updates !== undefined) {
          const result = store.syncWrite(active.row.id, body.updates);
          if (result.status !== 200) {
            sendJson(res, result.status, { error: result.error }, cors);
            return;
          }
          sendJson(res, 200, result, cors);
          return;
        }
        sendJson(res, 200, store.syncRead(active.row.id, body.namespaces), cors);
        return;
      }

      if (op === 'delete') {
        const result = await store.deleteAccount(active.row.id, body.password);
        if (result.status !== 200) {
          sendJson(res, result.status, { error: result.error }, cors);
          return;
        }
        sendJson(res, 200, { ok: true }, {
          ...cors,
          'Set-Cookie': sessionCookie('', { secure: isSecure, maxAge: 0 }),
        });
        return;
      }

      // Frame library routes require a verified account.
      if (!active.row.verified) {
        sendJson(res, 403, { error: 'unverified' }, cors);
        return;
      }

      if (op === 'library') {
        sendJson(res, 200, { purchases: store.getLibrary(active.row.id) }, cors);
        return;
      }

      if (op === 'license') {
        const result = store.getLicense(active.row.id, body.session_id);
        if (result.status !== 200) {
          sendJson(res, result.status, { error: result.error }, cors);
          return;
        }
        sendJson(res, 200, { version: result.version, license_key: result.license_key }, cors);
        return;
      }

      if (op === 'downloads') {
        const apiBase = `${proto}://${host}${normalizedPrefix}`;
        sendJson(res, 200, { downloads: store.getDownloads(active.row.id, apiBase) }, cors);
        return;
      }

      sendJson(res, 404, { error: 'Not found.' }, cors);
      return;
    }

    if (staticDir && (req.method === 'GET' || req.method === 'HEAD')) {
      if (serveStatic(req, res, staticDir, url.pathname, normalizedPrefix || '/api')) return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  };
}

export function createAccountServer(options = {}) {
  const store = options.store ?? createAccountStore(options.dbPath, {
    requireVerification: options.requireVerification,
  });
  const handler = createAccountHandler(store, options);
  const server = createServer(handler);
  server.store = store;
  return server;
}

function parseArgs(argv) {
  const config = {
    host: '127.0.0.1',
    port: 8767,
    dbPath: resolve(process.cwd(), '.cache/accounts.sqlite'),
    staticDir: null,
    allowedOrigins: [],
    apiPrefix: '/api',
    requireVerification: false,
    secureCookies: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node server/account-server.mjs [options]
  --host <addr>           Bind address (default 127.0.0.1)
  --port <num>            Listen port (default 8767)
  --db <path>             SQLite database file (default .cache/accounts.sqlite)
  --static <dir>          Also serve the static site and enable local /assets/account.json
  --origin <url>          Allow a cross-origin site URL (repeatable)
  --prefix <path>         API route prefix (default /api)
  --require-verification  Require email verification before library access
  --secure-cookies        Always mark session cookies Secure`);
      process.exit(0);
    } else if (arg === '--host') config.host = argv[++i];
    else if (arg === '--port') config.port = Number(argv[++i]);
    else if (arg === '--db') config.dbPath = resolve(argv[++i]);
    else if (arg === '--static') config.staticDir = resolve(argv[++i]);
    else if (arg === '--origin') config.allowedOrigins.push(argv[++i]);
    else if (arg === '--prefix') config.apiPrefix = argv[++i];
    else if (arg === '--require-verification') config.requireVerification = true;
    else if (arg === '--secure-cookies') config.secureCookies = true;
  }
  return config;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const config = parseArgs(process.argv.slice(2));
  const server = createAccountServer(config);
  server.listen(config.port, config.host, () => {
    const mode = config.staticDir ? `site + accounts (${config.staticDir})` : 'accounts API';
    console.log(`gideoncox.com ${mode} listening on http://${config.host}:${config.port}`);
    console.log(`SQLite database: ${config.dbPath}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.close(() => {
        server.store.close();
        process.exit(0);
      });
    });
  }
}
