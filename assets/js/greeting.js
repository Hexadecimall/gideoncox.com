import { reveal, setMenu } from './navigation.js';
import { siteAccount } from './account-sync.mjs';

const toggle = document.querySelector('#greeting-toggle');
const panel = document.querySelector('#greeting-panel');
const label = document.querySelector('#greeting-label');
const text = document.querySelector('#greeting-text');
const form = document.querySelector('#greeting-form');
const input = document.querySelector('#greeting-name');
const next = document.querySelector('#greeting-next');
const footerNote = panel?.querySelector('.quote-footer span');
const NAME_KEY = 'site-greeting-name';
const LAST_KEY = 'site-greeting-last';

// {USER} is the visitor's account display name, chosen local name, or "friend".
const greetings = [
  'Welcome, {USER}!',
  'What do you want to work on today, {USER}?',
  'Good {TIME}, {USER}.',
  'Back again, {USER}? Nice.',
  'Ready to ship something, {USER}?',
  'Hey {USER}, the compilers are warm.',
  'Got a bug to squash, {USER}?',
  'Pick a tool, {USER}. Any tool.',
  'Make something weird today, {USER}.',
  '{USER}, the doodle pad misses you.',
  'Everything here runs in your browser, {USER}.',
  'One more Hop run, {USER}?',
];

function storedName() {
  try { return clean(localStorage.getItem(NAME_KEY) ?? ''); } catch { return ''; }
}

function clean(value) {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
}

function timeOfDay() {
  const hour = new Date().getHours();
  return hour < 5 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
}

function pick() {
  let last = -1;
  try { last = Number(sessionStorage.getItem(LAST_KEY) ?? -1); } catch { /* optional */ }
  let index = Math.floor(Math.random() * greetings.length);
  if (index === last) index = (index + 1) % greetings.length;
  try { sessionStorage.setItem(LAST_KEY, String(index)); } catch { /* optional */ }
  return index;
}

let current = pick();
let name = storedName();

function activeName() {
  if (siteAccount?.authenticated) {
    return clean(siteAccount.account?.display_name || '') || name || clean(siteAccount.account?.email?.split('@')[0] || '');
  }
  return name;
}

function renderFooter() {
  if (!footerNote) return;
  footerNote.replaceChildren();
  if (siteAccount?.authenticated) {
    const link = document.createElement('a');
    link.href = '/account/';
    link.textContent = 'Synced to your account';
    footerNote.append(link);
  } else if (siteAccount?.enabled) {
    footerNote.append('Saved locally · ');
    const link = document.createElement('a');
    link.href = '/account/';
    link.textContent = 'Sign in to sync';
    footerNote.append(link);
  } else {
    footerNote.textContent = 'Saved in this browser only.';
  }
}

function render() {
  const who = activeName();
  text.textContent = greetings[current].replaceAll('{USER}', who || 'friend').replaceAll('{TIME}', timeOfDay());
  label.textContent = who ? `Hi, ${who}` : 'Hello!';
  if (document.activeElement !== input) input.value = who;
  renderFooter();
}

function expand(open) {
  if (open && document.querySelector('#menu-toggle').getAttribute('aria-expanded') === 'true') setMenu(false);
  toggle.setAttribute('aria-expanded', String(open));
  reveal(panel, open);
}

toggle.addEventListener('click', () => expand(toggle.getAttribute('aria-expanded') !== 'true'));
next.addEventListener('click', () => {
  current = (current + 1 + Math.floor(Math.random() * (greetings.length - 1))) % greetings.length;
  render();
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  name = clean(input.value);
  input.value = name;
  try {
    if (name) localStorage.setItem(NAME_KEY, name);
    else localStorage.removeItem(NAME_KEY);
  } catch { /* The name still applies until the page closes. */ }
  if (siteAccount?.authenticated) {
    try { await siteAccount.setDisplayName(name); } catch { /* local fallback already saved */ }
  }
  render();
});
window.addEventListener('storage', event => {
  if (event.key !== NAME_KEY) return;
  name = storedName();
  render();
});
window.addEventListener('site-account-changed', () => {
  if (siteAccount?.authenticated && siteAccount.account?.display_name) {
    name = clean(siteAccount.account.display_name);
    try { localStorage.setItem(NAME_KEY, name); } catch { /* optional */ }
  }
  render();
});
document.addEventListener('click', event => {
  if (toggle.getAttribute('aria-expanded') === 'true' && !event.target.closest('.greeting-section')) expand(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
    expand(false);
    toggle.focus();
  }
});
render();
