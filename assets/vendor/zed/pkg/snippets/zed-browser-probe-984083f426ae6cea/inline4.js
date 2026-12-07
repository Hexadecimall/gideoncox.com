
const KEY = 'zed.browser.credentials.v1';
export function load_saved_credentials() {
  try { return localStorage.getItem(KEY) || ''; } catch { return ''; }
}
export function save_saved_credentials(json) {
  try { localStorage.setItem(KEY, json); } catch {}
}
