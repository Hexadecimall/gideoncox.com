// Keep this entry point under the editor's service worker scope. Pyright also
// uses it to start its own classic background workers.
importScripts('../../../assets/vendor/pyright/pyright.worker.js?v=1.1.299-actions-1');

// Acknowledge foreground startup separately from LSP initialization. Background
// Pyright workers communicate only with their parent analysis worker.
self.addEventListener('message', ({ data }) => {
  if (data?.type === 'browser/boot' && data.mode === 'foreground') self.postMessage({ type: 'pyright/ready' });
}, { once: true });
