import init, { formatProjectFile } from '../../../assets/vendor/ruff/0.17.6-project-1/ruff_wasm.js';

let ruff;

self.addEventListener('message', async ({ data: { id, text, project, path } }) => {
  try {
    ruff ??= init().catch(error => { ruff = undefined; throw error; });
    await ruff;
    postMessage({ id, text: formatProjectFile(text, path, project) });
  } catch (error) {
    postMessage({ id, error: error.message || String(error) });
  }
});
