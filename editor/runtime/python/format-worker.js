import init, { formatProjectFile, formatProjectRange } from '../../../assets/vendor/ruff/0.17.6-range-1/ruff_wasm.js';

let ruff;

self.addEventListener('message', async ({ data: { id, text, project, path, range } }) => {
  try {
    ruff ??= init().catch(error => { ruff = undefined; throw error; });
    await ruff;
    const result = range ? formatProjectRange(text, path, project, range) : formatProjectFile(text, path, project);
    postMessage({ id, result });
  } catch (error) {
    postMessage({ id, error: error.message || String(error) });
  }
});
