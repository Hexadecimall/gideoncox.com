let webKitStartup = Promise.resolve();

export function startLanguageWorker(start) {
  const agent = globalThis.navigator?.userAgent ?? '';
  const appleWebKit = /AppleWebKit\//.test(agent) && !/\b(?:Chromium|Chrome|Edg|OPR)\//.test(agent);
  if (!appleWebKit || !globalThis.navigator?.serviceWorker?.controller) return start();
  // WebKit can fail concurrent worker loads under the isolation service worker.
  // Queue initialization only. Servers process LSP requests independently afterward.
  const startup = webKitStartup.then(start);
  webKitStartup = startup.catch(() => {});
  return startup;
}
