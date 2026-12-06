import { BrowserLma } from '/lma/runtime/client.js?v=lma-shared-1';
import { presetModel } from '/lma/runtime/model-cache.js?v=lma-shared-1';

const CHAT_KEY = 'lma.chat.v1';
const SETTINGS_KEY = 'lma.settings.v1';
const TARGET_KEY = 'lma.target.v1';
const HISTORY_CHARS = 24_000;
const RECOMMENDED = 'agent';

const $ = selector => document.querySelector(selector);
const el = {
  engine: $('#engine'), engineName: $('#engine-name'), engineDetail: $('#engine-detail'),
  transfer: $('#transfer'), transferName: $('#transfer-name'), transferAmount: $('#transfer-amount'), transferBar: $('#transfer-bar'),
  library: $('#library'), starter: $('#starter'), recommended: $('#get-recommended'), importModel: $('#import-model'),
  searchForm: $('#search-form'), searchInput: $('#search-input'), results: $('#search-results'),
  desktopForm: $('#desktop-form'), desktopUrl: $('#desktop-url'), desktopKey: $('#desktop-key'),
  desktopConnect: $('#desktop-connect'), desktopDisconnect: $('#desktop-disconnect'),
  select: $('#model-select'), settingsToggle: $('#settings-toggle'), settings: $('#settings-panel'),
  system: $('#system-prompt'), maxTokens: $('#max-tokens'), maxTokensValue: $('#max-tokens-value'),
  temperature: $('#temperature'), temperatureValue: $('#temperature-value'),
  messages: $('#messages'), welcome: $('#welcome'), ideas: $('#prompt-ideas'), newChat: $('#new-chat'),
  composer: $('#composer'), prompt: $('#prompt'), send: $('#send'), stop: $('#stop'), status: $('#chat-status'),
};

const pending = new Map();
let library = [];
let desktopModels = [];
let target = read(TARGET_KEY, null);
let history = read(CHAT_KEY, []).filter(m => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string');
let settings = { system: '', maxTokens: 512, temperature: 0.7, ...read(SETTINGS_KEY, {}) };
let current;
let switching = false;

const lma = new BrowserLma(receive, undefined, message => say(message, 'warn'));

function read(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    window.dispatchEvent(new CustomEvent('site-sync-dirty', { detail: { namespace: 'lma' } }));
  } catch { /* Private mode keeps the session working. */ }
}

function bytes(value) {
  if (!Number.isFinite(value)) return '';
  return value >= 1e9 ? `${(value / 1e9).toFixed(2)} GB` : `${Math.max(1, Math.round(value / 1e6))} MB`;
}

function say(message, tone = '') {
  el.status.textContent = message ?? '';
  el.status.dataset.tone = tone;
}

function node(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') element.className = value;
    else if (key === 'text') element.textContent = value;
    else if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else if (value === true) element.setAttribute(key, '');
    else if (value !== false && value != null) element.setAttribute(key, value);
  }
  element.append(...children.filter(child => child != null));
  return element;
}

function modelName(id) {
  return library.find(model => model.id === id)?.name ?? (id === RECOMMENDED ? 'Qwen3 0.6B' : 'GGUF model');
}

// Engine state

function updateEngine() {
  let state = 'idle';
  let name = 'No model loaded';
  let detail = library.length ? 'Choose a downloaded model to load it.' : 'Download or import a GGUF to start.';
  if (target?.type === 'desktop') {
    state = 'ready';
    name = target.id;
    detail = 'Desktop LMA on this computer';
  } else if (lma.loading || lma.restoring || switching) {
    state = 'busy';
    name = `Loading ${modelName(lma.loading?.kind ?? lma.selectedModel ?? target?.id)}…`;
    detail = 'Reading weights into the WebAssembly worker.';
  } else if (!el.transfer.hidden) {
    state = 'busy';
    name = `Saving ${el.transferName.textContent}…`;
    detail = 'Writing the GGUF to browser storage.';
  } else if (lma.ready && lma.loadedModel) {
    state = 'ready';
    name = modelName(lma.loadedModel.kind);
    detail = 'Loaded in this tab · 8K context';
  } else if (lma.selectedModel) {
    name = modelName(lma.selectedModel);
    detail = 'Loads when you send a message.';
  }
  if (current) state = 'busy';
  el.engine.dataset.state = state;
  el.engineName.textContent = name;
  el.engineDetail.textContent = detail;
  for (const item of el.library.children) {
    const active = target?.type === 'browser' && item.dataset.id === target.id;
    item.toggleAttribute('data-active', active);
  }
}

function showTransfer(received, total, name) {
  const first = el.transfer.hidden;
  el.transfer.hidden = false;
  el.transferName.textContent = name;
  el.transferAmount.textContent = total ? `${bytes(received)} / ${bytes(total)}` : bytes(received);
  el.transferBar.style.width = total ? `${Math.min(100, received / total * 100)}%` : '0';
  if (first) updateEngine();
}

function hideTransfer() {
  el.transfer.hidden = true;
  updateEngine();
}

// Model library

async function refreshLibrary() {
  try {
    library = await lma.manage('library');
  } catch (error) {
    library = [];
    say(`Browser storage is unavailable: ${error.message}`, 'error');
  }
  renderLibrary();
  renderSelect();
}

function renderLibrary() {
  el.library.replaceChildren(...library.map(model => node('li', { 'data-id': model.id },
    node('strong', { text: model.name, title: model.name }),
    node('small', { text: [bytes(model.bytes), model.repository || 'Imported'].filter(Boolean).join(' · ') }),
    node('div', { class: 'lma-row' },
      node('button', { type: 'button', text: 'Load', onclick: () => choose({ type: 'browser', id: model.id }) }),
      node('button', { type: 'button', class: 'lma-ghost', text: 'Remove', 'aria-label': `Remove ${model.name}`, onclick: () => remove(model) })),
  )));
  el.starter.hidden = library.some(model => model.id === RECOMMENDED);
  updateEngine();
}

function renderSelect() {
  const options = [];
  if (library.length) {
    options.push(node('optgroup', { label: 'In this browser' },
      ...library.map(model => node('option', { value: `browser:${model.id}`, text: model.name }))));
  }
  if (desktopModels.length) {
    options.push(node('optgroup', { label: 'Desktop LMA' },
      ...desktopModels.map(id => node('option', { value: `desktop:${id}`, text: id }))));
  }
  if (!options.length) options.push(node('option', { value: '', text: 'No models yet' }));
  el.select.replaceChildren(...options);
  if (target && ![...el.select.options].some(option => option.value === `${target.type}:${target.id}`)) target = null;
  if (!target && library.length) {
    const saved = library.find(model => model.id === lma.selectedModel);
    target = { type: 'browser', id: (saved ?? library[0]).id };
  }
  el.select.value = target ? `${target.type}:${target.id}` : '';
  el.select.disabled = !library.length && !desktopModels.length;
  document.querySelector('.lma-app').toggleAttribute('data-empty', el.select.disabled);
  updateEngine();
}

async function choose(next) {
  if (current) {
    say('Wait for the reply to finish, or stop it first.');
    el.select.value = target ? `${target.type}:${target.id}` : '';
    return;
  }
  target = next;
  write(TARGET_KEY, target);
  el.select.value = `${target.type}:${target.id}`;
  if (target.type !== 'browser' || (lma.ready && lma.loadedModel?.kind === target.id)) {
    updateEngine();
    return;
  }
  switching = true;
  updateEngine();
  say('');
  try {
    await lma.manage('use', target.id);
    say(`${modelName(target.id)} is ready.`);
  } catch (error) {
    say(error.message, 'error');
    el.engine.dataset.state = 'error';
  } finally {
    switching = false;
    updateEngine();
  }
}

async function remove(model) {
  if (!confirm(`Remove ${model.name} from browser storage? Zed’s LMA uses the same library.`)) return;
  try {
    await lma.manage('remove', model.id);
    if (target?.type === 'browser' && target.id === model.id) target = null;
    say(`Removed ${model.name}.`);
  } catch (error) {
    say(error.message, 'error');
  }
  await refreshLibrary();
}

async function install(candidate) {
  const buttons = document.querySelectorAll('[data-install]');
  buttons.forEach(button => { button.disabled = true; });
  el.recommended.disabled = true;
  showTransfer(0, candidate.bytes, candidate.name ?? candidate.filename);
  try {
    await lma.manage('install', candidate, showTransfer);
    await refreshLibrary();
    say(`Downloaded ${candidate.name ?? candidate.filename}.`);
    if (!lma.ready && !current) await choose({ type: 'browser', id: candidate.id });
  } catch (error) {
    say(error.message, 'error');
  } finally {
    hideTransfer();
    buttons.forEach(button => { button.disabled = false; });
    el.recommended.disabled = false;
    markInstalled();
  }
}

function markInstalled() {
  const ids = new Set(library.map(model => model.id));
  for (const button of document.querySelectorAll('[data-install]')) {
    if (ids.has(button.dataset.install)) {
      button.textContent = 'Downloaded';
      button.disabled = true;
    }
  }
}

// Hugging Face search

async function search(query) {
  el.results.replaceChildren(node('p', { class: 'lma-note', text: 'Searching…' }));
  try {
    const repositories = await lma.manage('search', query);
    if (!repositories.length) {
      el.results.replaceChildren(node('p', { class: 'lma-note', text: 'No public GGUF repositories found.' }));
      return;
    }
    el.results.replaceChildren(...repositories.slice(0, 12).map(repository => {
      const files = node('ul', { class: 'lma-files', hidden: true });
      const button = node('button', { type: 'button', class: 'lma-repo', 'aria-expanded': 'false', onclick: () => toggleRepository(button, files, repository) },
        node('span', { text: repository }), node('span', { 'aria-hidden': 'true', text: '›' }));
      return node('div', {}, button, files);
    }));
    if (repositories.length === 1) el.results.querySelector('.lma-repo').click();
  } catch (error) {
    el.results.replaceChildren(node('p', { class: 'lma-note', text: error.message }));
  }
}

async function toggleRepository(button, list, repository) {
  const open = button.getAttribute('aria-expanded') !== 'true';
  button.setAttribute('aria-expanded', String(open));
  list.hidden = !open;
  if (!open || list.childElementCount) return;
  list.append(node('li', { text: 'Loading files…' }));
  try {
    const files = (await lma.manage('files', repository)).sort((a, b) => a.bytes - b.bytes);
    list.replaceChildren(...(files.length ? files.map(file => node('li', {},
      node('span', { title: file.name, text: file.name }),
      node('small', { text: bytes(file.bytes) }),
      node('button', { type: 'button', 'data-install': file.id, text: 'Download', onclick: () => install(file) }),
    )) : [node('li', { text: 'No downloadable GGUF files.' })]));
    markInstalled();
  } catch (error) {
    list.replaceChildren(node('li', { text: error.message }));
  }
}

// Desktop LMA

async function connectDesktop(event) {
  event.preventDefault();
  el.desktopConnect.disabled = true;
  try {
    desktopModels = await lma.manage('connect', { url: el.desktopUrl.value, key: el.desktopKey.value });
    el.desktopDisconnect.hidden = false;
    say(desktopModels.length ? `Connected to desktop LMA (${desktopModels.length} model${desktopModels.length === 1 ? '' : 's'}).` : 'Desktop LMA has no models.');
    try {
      localStorage.setItem('lma.desktop-url', el.desktopUrl.value);
      window.dispatchEvent(new CustomEvent('site-sync-dirty', { detail: { namespace: 'lma' } }));
    } catch { /* optional */ }
    renderSelect();
    if (desktopModels.length) await choose({ type: 'desktop', id: desktopModels[0] });
  } catch (error) {
    say(error.message, 'error');
  } finally {
    el.desktopConnect.disabled = false;
  }
}

async function disconnectDesktop() {
  await lma.manage('disconnect');
  desktopModels = [];
  el.desktopDisconnect.hidden = true;
  if (target?.type === 'desktop') target = null;
  renderSelect();
  say('Disconnected from desktop LMA.');
}

// Markdown, rendered as DOM nodes so model output never becomes markup.

function inline(text) {
  const out = [];
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|_([^_\n]+)_|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) out.push(text.slice(last, match.index));
    if (match[1]) out.push(node('code', { text: match[1] }));
    else if (match[2]) out.push(node('strong', { text: match[2] }));
    else if (match[3] || match[4]) out.push(node('em', { text: match[3] ?? match[4] }));
    else out.push(node('a', { href: match[6], target: '_blank', rel: 'noopener noreferrer', text: match[5] }));
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function lines(element, text) {
  text.split('\n').forEach((line, index) => {
    if (index) element.append(node('br'));
    element.append(...inline(line));
  });
  return element;
}

function codeBlock(code, language) {
  const copy = node('button', { type: 'button', text: 'Copy', onclick: async () => {
    try { await navigator.clipboard.writeText(code); copy.textContent = 'Copied'; } catch { copy.textContent = 'Blocked'; }
    setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
  } });
  return node('div', { class: 'lma-code' }, node('pre', {}, node('code', { 'data-language': language || false, text: code })), copy);
}

function blocks(text) {
  const out = [];
  for (const chunk of text.split(/\n{2,}/)) {
    const rows = chunk.split('\n');
    const heading = /^(#{1,4})\s+(.*)$/.exec(rows[0]);
    if (heading && rows.length === 1) {
      out.push(node(heading[1].length <= 2 ? 'h3' : 'h4', {}, ...inline(heading[2])));
    } else if (rows.every(row => /^\s*[-*•]\s+/.test(row) || !row.trim())) {
      out.push(node('ul', {}, ...rows.filter(row => row.trim()).map(row => node('li', {}, ...inline(row.replace(/^\s*[-*•]\s+/, ''))))));
    } else if (rows.every(row => /^\s*\d+[.)]\s+/.test(row) || !row.trim())) {
      out.push(node('ol', {}, ...rows.filter(row => row.trim()).map(row => node('li', {}, ...inline(row.replace(/^\s*\d+[.)]\s+/, ''))))));
    } else if (chunk.trim()) {
      out.push(lines(node('p'), chunk.trim()));
    }
  }
  return out;
}

function markdown(text) {
  const out = [];
  const fence = /```([\w+-]*)\n?([\s\S]*?)(?:```|$)/g;
  let last = 0;
  for (const match of text.matchAll(fence)) {
    out.push(...blocks(text.slice(last, match.index)));
    out.push(codeBlock(match[2].replace(/\n$/, ''), match[1]));
    last = match.index + match[0].length;
  }
  out.push(...blocks(text.slice(last)));
  return out;
}

function renderReply(bubble, raw) {
  const think = /^\s*<think>([\s\S]*?)(<\/think>|$)/.exec(raw);
  const parts = [];
  let answer = raw;
  if (think) {
    answer = raw.slice(think[0].length);
    if (think[1].trim()) {
      parts.push(node('details', { class: 'lma-think', open: !think[2] },
        node('summary', { text: think[2] ? 'Reasoning' : 'Thinking…' }), node('div', { text: think[1].trim() })));
    }
  }
  parts.push(...markdown(answer.replace(/^\s+/, '')));
  bubble.replaceChildren(...parts);
}

// Chat

function message(role, content, meta) {
  const bubble = node('div', { class: 'lma-bubble' });
  if (role === 'user') bubble.textContent = content;
  else renderReply(bubble, content);
  const item = node('article', { class: 'lma-msg', 'data-role': role }, bubble,
    node('div', { class: 'lma-meta', text: meta ?? '' }));
  el.welcome.hidden = true;
  el.messages.append(item);
  return item;
}

function scrollToEnd(force = false) {
  const { scrollTop, scrollHeight, clientHeight } = el.messages;
  if (force || scrollHeight - scrollTop - clientHeight < 140) el.messages.scrollTop = scrollHeight;
}

function renderHistory() {
  el.messages.querySelectorAll('.lma-msg').forEach(item => item.remove());
  el.welcome.hidden = history.length > 0;
  for (const entry of history) message(entry.role, entry.content, entry.meta);
  scrollToEnd(true);
}

function requestMessages() {
  const turns = [];
  let size = 0;
  for (let index = history.length - 1; index >= 0 && turns.length < 100; index--) {
    size += history[index].content.length;
    if (size > HISTORY_CHARS && turns.length) break;
    turns.unshift({ role: history[index].role, content: history[index].content });
  }
  while (turns[0]?.role === 'assistant') turns.shift();
  const system = settings.system.trim();
  return system ? [{ role: 'system', content: system }, ...turns] : turns;
}

function setBusy(busy) {
  el.send.hidden = busy;
  el.stop.hidden = !busy;
  el.prompt.disabled = false;
  updateEngine();
}

function send(text) {
  const content = text.trim();
  if (!content || current) return;
  if (!target) {
    say(library.length ? 'Choose a model first.' : 'Download a model first: try the recommended Qwen3 0.6B.', 'error');
    return;
  }
  if (target.type === 'browser' && lma.selectedModel !== target.id && !lma.loading) {
    say('Loading the selected model…');
    choose(target).then(() => { if (lma.selectedModel === target.id) send(content); });
    return;
  }
  history.push({ role: 'user', content });
  message('user', content);
  el.prompt.value = '';
  resizePrompt();
  const item = message('assistant', '');
  item.toggleAttribute('data-streaming', true);
  scrollToEnd(true);
  const id = crypto.randomUUID();
  const request = { id, item, raw: '', started: performance.now(), first: 0, model: target.type === 'desktop' ? target.id : modelName(target.id) };
  current = request;
  pending.set(id, request);
  setBusy(true);
  say(target.type === 'browser' && !lma.ready ? 'Loading the model…' : '');
  const options = {
    messages: requestMessages(),
    maxTokens: settings.maxTokens,
    temperature: settings.temperature,
    seed: crypto.getRandomValues(new Uint32Array(1))[0],
    stop: [],
  };
  if (target.type === 'desktop') options.desktopModel = target.id;
  try {
    lma.start(id, options);
  } catch (error) {
    finish(request, { error: error.message });
  }
}

let frame = 0;
function receive(id, json) {
  const request = pending.get(id);
  if (!request) return;
  const data = JSON.parse(json);
  if (typeof data.text === 'string') {
    if (!request.first) {
      request.first = performance.now();
      say('');
    }
    request.raw += data.text;
    if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (current) {
          renderReply(current.item.querySelector('.lma-bubble'), current.raw);
          scrollToEnd();
        }
      });
    }
  }
  if (data.done || data.error) finish(request, data);
}

function finish(request, data) {
  pending.delete(request.id);
  if (current === request) current = undefined;
  const bubble = request.item.querySelector('.lma-bubble');
  request.item.removeAttribute('data-streaming');
  let meta = request.model;
  if (data.error && !request.raw) {
    bubble.textContent = data.error;
    bubble.classList.add('lma-error');
    history.pop();
    say(data.error, 'error');
  } else {
    renderReply(bubble, request.raw || '…');
    const seconds = request.first ? (performance.now() - request.first) / 1000 : 0;
    const tokens = data.completionTokens;
    if (Number.isFinite(tokens)) meta += ` · ${tokens} tokens`;
    if (Number.isFinite(tokens) && seconds > 0.2) meta += ` · ${(tokens / seconds).toFixed(1)} tok/s`;
    if (data.finishReason === 'length') meta += ' · reply limit reached';
    if (data.finishReason === 'cancelled' || data.stopped) meta += ' · stopped';
    if (data.error) say(data.error, 'error');
    history.push({ role: 'assistant', content: request.raw, meta });
    request.item.querySelector('.lma-meta').textContent = meta;
  }
  write(CHAT_KEY, history.slice(-100));
  setBusy(false);
  scrollToEnd();
}

function stop() {
  if (!current) return;
  const request = current;
  lma.cancel(request.id);
  finish(request, { done: true, stopped: true });
}

function resizePrompt() {
  el.prompt.style.height = 'auto';
  el.prompt.style.height = `${Math.min(el.prompt.scrollHeight, 200)}px`;
}

// Settings

function renderSettings() {
  el.system.value = settings.system;
  el.maxTokens.value = settings.maxTokens;
  el.temperature.value = settings.temperature;
  el.maxTokensValue.textContent = `${settings.maxTokens} tokens`;
  el.temperatureValue.textContent = Number(settings.temperature).toFixed(1);
}

function saveSettings() {
  settings = {
    system: el.system.value.slice(0, 4000),
    maxTokens: Math.min(4096, Math.max(32, Math.round(Number(el.maxTokens.value) || 512))),
    temperature: Math.min(2, Math.max(0, Number(el.temperature.value) || 0)),
  };
  write(SETTINGS_KEY, settings);
  window.addEventListener('site-data-synced', () => {
  if (current) return;
  settings = { system: '', maxTokens: 512, temperature: 0.7, ...read(SETTINGS_KEY, {}) };
  history = read(CHAT_KEY, []).filter(m => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string');
  try { el.desktopUrl.value = localStorage.getItem('lma.desktop-url') || el.desktopUrl.value; } catch { /* optional */ }
  renderSettings();
  renderHistory();
});

renderSettings();
}

// Wiring

el.select.addEventListener('change', () => {
  const [type, ...rest] = el.select.value.split(':');
  if (type) choose({ type, id: rest.join(':') });
});
el.recommended.addEventListener('click', () => install(presetModel(RECOMMENDED)));
el.importModel.addEventListener('click', async () => {
  try {
    const result = await lma.manage('import', undefined, showTransfer);
    if (result) {
      await refreshLibrary();
      say('Imported the GGUF into browser storage.');
    }
  } catch (error) {
    say(error.message, 'error');
  } finally {
    hideTransfer();
  }
});
el.searchForm.addEventListener('submit', event => {
  event.preventDefault();
  search(el.searchInput.value);
});
document.querySelectorAll('[data-search]').forEach(button => button.addEventListener('click', () => {
  el.searchInput.value = button.dataset.search;
  search(button.dataset.search);
}));
el.desktopForm.addEventListener('submit', connectDesktop);
el.desktopDisconnect.addEventListener('click', disconnectDesktop);
el.settingsToggle.addEventListener('click', () => {
  const open = el.settings.hidden;
  el.settings.hidden = !open;
  el.settingsToggle.setAttribute('aria-expanded', String(open));
});
for (const input of [el.system, el.maxTokens, el.temperature]) input.addEventListener('input', saveSettings);
el.newChat.addEventListener('click', () => {
  stop();
  history = [];
  write(CHAT_KEY, history);
  renderHistory();
  say('');
  el.prompt.focus();
});
el.ideas.addEventListener('click', event => {
  if (event.target instanceof HTMLButtonElement) send(event.target.textContent);
});
el.composer.addEventListener('submit', event => {
  event.preventDefault();
  send(el.prompt.value);
});
el.prompt.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    send(el.prompt.value);
  }
});
el.prompt.addEventListener('input', resizePrompt);
el.stop.addEventListener('click', stop);
try { el.desktopUrl.value = localStorage.getItem('lma.desktop-url') || el.desktopUrl.value; } catch { /* optional */ }

window.addEventListener('site-data-synced', () => {
  if (current) return;
  settings = { system: '', maxTokens: 512, temperature: 0.7, ...read(SETTINGS_KEY, {}) };
  history = read(CHAT_KEY, []).filter(m => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string');
  try { el.desktopUrl.value = localStorage.getItem('lma.desktop-url') || el.desktopUrl.value; } catch { /* optional */ }
  renderSettings();
  renderHistory();
});

renderSettings();
renderHistory();
setInterval(updateEngine, 1500);
await lma.restoreModel();
if (target?.type === 'desktop') target = null;
await refreshLibrary();
