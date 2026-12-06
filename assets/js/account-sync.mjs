import { AccountClient } from './account-client.mjs';
import { validateAccountConfig } from './service-config.mjs';

const ZED_DB_NAME = 'zed-workspace-files';
const ZED_SETTINGS_PATH = '/home/web/.config/zed/settings.json';
const ZED_KEYMAP_PATH = '/home/web/.config/zed/keymap.json';
const DEBOUNCE_MS = 650;

function readJson(storage, key) {
  try {
    const raw = storage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function writeJson(storage, key, value) {
  try {
    if (value == null) storage?.removeItem(key);
    else storage?.setItem(key, JSON.stringify(value));
  } catch { /* private mode */ }
}

function campaignScore(campaign) {
  if (!campaign || typeof campaign !== 'object') return -1;
  const level = Number(campaign.level) || 0;
  const xp = Number(campaign.xp) || 0;
  const credits = Number(campaign.credits) || 0;
  const skills = Object.keys(campaign.skills || {}).length;
  const upgrades = Object.keys(campaign.upgrades || {}).length;
  const stages = Array.isArray(campaign.cleared) ? campaign.cleared.length : Number(campaign.unlockedStage) || 0;
  return level * 10000 + xp + credits + skills * 500 + upgrades * 500 + stages * 2000;
}

export function mergeHop(local, remote) {
  const localBest = Math.max(0, Number(local?.best) || 0);
  const remoteBest = Math.max(0, Number(remote?.best) || 0);
  const best = Math.max(localBest, remoteBest);
  const localScore = campaignScore(local?.campaign);
  const remoteScore = campaignScore(remote?.campaign);
  const campaign = remoteScore >= localScore ? (remote?.campaign ?? local?.campaign ?? null) : local.campaign;
  return { best, campaign };
}

export function mergeTyping(local, remote) {
  const l = local && typeof local === 'object' ? local : {};
  const r = remote && typeof remote === 'object' ? remote : {};
  const mergeMap = (a = {}, b = {}) => {
    const out = { ...a };
    for (const [k, v] of Object.entries(b || {})) {
      if (!v || typeof v !== 'object') continue;
      const cur = out[k];
      const wpmNew = Number(v.wpm) || 0;
      const wpmOld = Number(cur?.wpm) || 0;
      const accNew = Number(v.accuracy) || 0;
      const accOld = Number(cur?.accuracy) || 0;
      if (!cur || wpmNew > wpmOld || (wpmNew === wpmOld && accNew > accOld) || (v.completed && !cur.completed)) {
        out[k] = v;
      }
    }
    return out;
  };
  return {
    best: mergeMap(l.best, r.best),
    lessons: mergeMap(l.lessons, r.lessons),
    options: r.options && typeof r.options === 'object' ? { ...(l.options || {}), ...r.options } : (l.options || {}),
  };
}

export function mergeLma(local, remote) {
  const l = local && typeof local === 'object' ? local : {};
  const r = remote && typeof remote === 'object' ? remote : {};
  const localChat = Array.isArray(l.chat) ? l.chat : [];
  const remoteChat = Array.isArray(r.chat) ? r.chat : [];
  return {
    settings: r.settings && typeof r.settings === 'object' ? r.settings : (l.settings ?? null),
    chat: remoteChat.length >= localChat.length ? remoteChat.slice(-100) : localChat.slice(-100),
    target: r.target ?? l.target ?? null,
    desktopUrl: typeof r.desktopUrl === 'string' && r.desktopUrl ? r.desktopUrl : (l.desktopUrl ?? ''),
  };
}

async function openZedWorkspaceDb() {
  if (typeof indexedDB === 'undefined') return null;
  return new Promise(resolve => {
    try {
      const req = indexedDB.open(ZED_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries');
        if (!db.objectStoreNames.contains('state')) db.createObjectStore('state');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

async function readZedConfig() {
  const db = await openZedWorkspaceDb();
  if (!db) return null;
  try {
    const tx = db.transaction('entries', 'readonly');
    const store = tx.objectStore('entries');
    const getEntry = path => new Promise(resolve => {
      const r = store.get(path);
      r.onsuccess = () => resolve(r.result ?? null);
      r.onerror = () => resolve(null);
    });
    const [settingsRow, keymapRow] = await Promise.all([
      getEntry(ZED_SETTINGS_PATH),
      getEntry(ZED_KEYMAP_PATH),
    ]);
    const decode = async row => {
      const blob = row?.[2];
      if (!blob || typeof blob.text !== 'function') return null;
      const text = await blob.text();
      return text.length <= 131072 ? text : null;
    };
    const [settingsJson, keymapJson] = await Promise.all([decode(settingsRow), decode(keymapRow)]);
    if (settingsJson === null && keymapJson === null) return null;
    return { settingsJson, keymapJson };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

async function writeZedConfig(remote) {
  if (!remote || typeof remote !== 'object') return;
  const puts = [];
  if (typeof remote.settingsJson === 'string' && remote.settingsJson.length <= 131072) {
    puts.push([ZED_SETTINGS_PATH, remote.settingsJson]);
  }
  if (typeof remote.keymapJson === 'string' && remote.keymapJson.length <= 131072) {
    puts.push([ZED_KEYMAP_PATH, remote.keymapJson]);
  }
  if (!puts.length) return;
  const db = await openZedWorkspaceDb();
  if (!db) return;
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['entries', 'state'], 'readwrite');
      const entries = tx.objectStore('entries');
      const state = tx.objectStore('state');
      const headReq = state.get('revision');
      headReq.onsuccess = () => {
        const rev = (Number(headReq.result) || 0) + 1;
        const now = Date.now();
        for (const dir of ['/home', '/home/web', '/home/web/.config', '/home/web/.config/zed']) {
          const check = entries.get(dir);
          check.onsuccess = () => {
            if (!check.result) entries.put([dir, now, null, rev], dir);
          };
        }
        for (const [path, text] of puts) {
          entries.put([path, now, new Blob([text], { type: 'application/json' }), rev], path);
        }
        state.put(rev, 'revision');
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch { /* best-effort when IndexedDB is locked */ }
  finally { db.close(); }
}

async function readLocalNamespace(namespace, storage = globalThis.localStorage) {
  switch (namespace) {
    case 'preferences':
      return readJson(storage, 'site-preferences-v1');
    case 'hop': {
      const best = Math.max(0, Number(storage?.getItem('hop-best')) || 0);
      const campaign = readJson(storage, 'hop-campaign');
      return best > 0 || campaign ? { best, campaign } : null;
    }
    case 'typing':
      return readJson(storage, 'typing-progress-v1');
    case 'lma': {
      const settings = readJson(storage, 'lma.settings.v1');
      const chat = readJson(storage, 'lma.chat.v1');
      const target = readJson(storage, 'lma.target.v1');
      let desktopUrl = '';
      try { desktopUrl = storage?.getItem('lma.desktop-url') || ''; } catch { /* optional */ }
      return settings || (Array.isArray(chat) && chat.length) || target || desktopUrl
        ? { settings, chat: Array.isArray(chat) ? chat.slice(-100) : [], target, desktopUrl }
        : null;
    }
    case 'doodle': {
      let pixels = '';
      try { pixels = storage?.getItem('doodle-pixels-v1') || ''; } catch { /* optional */ }
      return pixels ? { pixels } : null;
    }
    case 'zed':
      return readZedConfig();
    default:
      return null;
  }
}

export function createSiteAccount({
  configPath = '/assets/account.json',
  fetcher = globalThis.fetch?.bind(globalThis),
  storage = globalThis.localStorage,
  view = globalThis.window,
} = {}) {
  let enabled = false;
  let client = null;
  let session = Object.freeze({ authenticated: false });
  let suppressPush = false;
  const dirty = new Set();
  let flushTimer = null;

  function emitChange() {
    try {
      view?.dispatchEvent?.(new CustomEvent('site-account-changed', {
        detail: { enabled, authenticated: session.authenticated, account: session.account ?? null },
      }));
    } catch { /* non-browser test env */ }
  }

  function updateHeaderIndicators() {
    const doc = view?.document;
    if (!doc) return;
    const toggle = doc.querySelector('#greeting-toggle');
    if (toggle) toggle.toggleAttribute('data-signed-in', session.authenticated);
    const displayName = session.account?.display_name || session.account?.email?.split('@')[0] || '';
    for (const link of doc.querySelectorAll('.menu-account')) {
      link.toggleAttribute('data-signed-in', session.authenticated);
      link.title = session.authenticated ? `Signed in as ${displayName || session.account.email}` : '';
    }
    const summary = doc.querySelector('[data-sync-summary]');
    if (summary && session.authenticated) {
      summary.textContent = 'Settings, greeting, Hop progress, Typing bests, LMA, and Zed config are synced.';
    }
  }

  async function applyRemoteAndMerge(remoteData = {}) {
    suppressPush = true;
    const pushBack = {};
    try {
      // 1. Preferences
      const localPref = await readLocalNamespace('preferences', storage);
      const remotePref = remoteData.preferences;
      if (remotePref && typeof remotePref === 'object') {
        if (view?.sitePreferences?.update) view.sitePreferences.update(remotePref);
        else writeJson(storage, 'site-preferences-v1', remotePref);
      } else if (localPref) {
        pushBack.preferences = localPref;
      }

      // 2. Hop progress
      const localHop = await readLocalNamespace('hop', storage);
      const remoteHop = remoteData.hop;
      if (localHop || remoteHop) {
        const merged = mergeHop(localHop, remoteHop);
        if (merged.best > 0) {
          try { storage?.setItem('hop-best', String(merged.best)); } catch { /* optional */ }
        }
        if (merged.campaign) writeJson(storage, 'hop-campaign', merged.campaign);
        if (!remoteHop || JSON.stringify(merged) !== JSON.stringify(remoteHop)) pushBack.hop = merged;
      }

      // 3. Typing progress
      const localTyping = await readLocalNamespace('typing', storage);
      const remoteTyping = remoteData.typing;
      if (localTyping || remoteTyping) {
        const merged = mergeTyping(localTyping, remoteTyping);
        writeJson(storage, 'typing-progress-v1', merged);
        if (!remoteTyping || JSON.stringify(merged) !== JSON.stringify(remoteTyping)) pushBack.typing = merged;
      }

      // 4. LMA settings & chats
      const localLma = await readLocalNamespace('lma', storage);
      const remoteLma = remoteData.lma;
      if (localLma || remoteLma) {
        const merged = mergeLma(localLma, remoteLma);
        if (merged.settings) writeJson(storage, 'lma.settings.v1', merged.settings);
        if (merged.chat.length) writeJson(storage, 'lma.chat.v1', merged.chat);
        if (merged.target) writeJson(storage, 'lma.target.v1', merged.target);
        if (merged.desktopUrl) {
          try { storage?.setItem('lma.desktop-url', merged.desktopUrl); } catch { /* optional */ }
        }
        if (!remoteLma || JSON.stringify(merged) !== JSON.stringify(remoteLma)) pushBack.lma = merged;
      }

      // 5. Doodle pad
      const localDoodle = await readLocalNamespace('doodle', storage);
      const remoteDoodle = remoteData.doodle;
      if (remoteDoodle?.pixels && typeof remoteDoodle.pixels === 'string') {
        try { storage?.setItem('doodle-pixels-v1', remoteDoodle.pixels); } catch { /* optional */ }
      } else if (localDoodle) {
        pushBack.doodle = localDoodle;
      }

      // 6. Zed settings.json / keymap.json
      const localZed = await readLocalNamespace('zed', storage);
      const remoteZed = remoteData.zed;
      if (remoteZed && (remoteZed.settingsJson !== null || remoteZed.keymapJson !== null)) {
        await writeZedConfig(remoteZed);
      } else if (localZed) {
        pushBack.zed = localZed;
      }
    } finally {
      suppressPush = false;
    }

    if (Object.keys(pushBack).length && client?.current.authenticated) {
      await client.syncWrite(pushBack).catch(() => {});
    }
    try { view?.dispatchEvent?.(new CustomEvent('site-data-synced')); } catch { /* optional */ }
  }

  async function syncNow() {
    if (!client?.current.authenticated) return false;
    const remote = await client.syncRead();
    await applyRemoteAndMerge(remote.data);
    return true;
  }

  async function flushDirty() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!client?.current.authenticated || !dirty.size) return;
    const namespaces = [...dirty];
    dirty.clear();
    const updates = {};
    for (const ns of namespaces) {
      const value = await readLocalNamespace(ns, storage);
      if (value !== null) updates[ns] = value;
    }
    if (Object.keys(updates).length) {
      await client.syncWrite(updates).catch(() => {});
    }
  }

  function schedulePush(namespace) {
    if (suppressPush || !client?.current.authenticated) return;
    dirty.add(namespace);
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => { void flushDirty(); }, DEBOUNCE_MS);
  }

  async function refresh() {
    if (!client) return session;
    try {
      session = await client.session();
    } catch {
      session = Object.freeze({ authenticated: false });
    }
    updateHeaderIndicators();
    emitChange();
    if (session.authenticated) await syncNow().catch(() => {});
    return session;
  }

  async function setDisplayName(name) {
    if (!client?.current.authenticated) return false;
    session = await client.updateProfile({ displayName: name });
    updateHeaderIndicators();
    emitChange();
    return true;
  }

  const ready = (async () => {
    if (!fetcher || !view?.location?.href) return session;
    try {
      const url = new URL(configPath, view.location.href).href;
      const res = await fetcher(url, { credentials: 'omit', redirect: 'error', cache: 'no-cache' });
      if (!res.ok) return session;
      const config = validateAccountConfig(await res.json());
      if (!config.enabled || !config.apiBaseUrl) return session;
      enabled = true;
      client = new AccountClient({ api: config.apiBaseUrl, baseUrl: view.location.href, fetcher });
      await refresh();
    } catch {
      // Static site without a live account server stays silent and local-only.
    }
    return session;
  })();

  if (view?.addEventListener) {
    view.addEventListener('site-preferences-changed', () => schedulePush('preferences'));
    view.addEventListener('site-sync-dirty', event => {
      if (event.detail?.namespace) schedulePush(event.detail.namespace);
    });
    view.addEventListener('site-account-auth-changed', () => { void refresh(); });
    view.addEventListener('pagehide', () => { void flushDirty(); });
  }

  return {
    get enabled() { return enabled; },
    get authenticated() { return session.authenticated; },
    get session() { return session; },
    get account() { return session.account ?? null; },
    get client() { return client; },
    ready,
    refresh,
    syncNow,
    push: schedulePush,
    flush: flushDirty,
    setDisplayName,
  };
}

export const siteAccount = typeof window !== 'undefined'
  ? (window.siteAccount ??= createSiteAccount())
  : null;
