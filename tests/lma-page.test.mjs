import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import test from 'node:test';
import { installedModels, installModel, presetModel } from '../lma/runtime/model-cache.js';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const exists = path => stat(new URL(`../${path}`, import.meta.url)).then(() => true, () => false);

async function pages(directory = '') {
  const found = [];
  for (const entry of await readdir(new URL(`../${directory}`, import.meta.url), { withFileTypes: true })) {
    const path = directory + entry.name;
    if (entry.isDirectory() && !['.git', 'tests', 'assets', 'editor'].includes(entry.name)) found.push(...await pages(`${path}/`));
    else if (entry.name === 'index.html') found.push(path);
  }
  return found;
}

test('the LMA page uses the shared header and the shared runtime', async () => {
  const page = await read('lma/index.html');
  assert.match(page, /<header id="site-header">/);
  assert.match(page, /<link href="https:\/\/gideoncox\.com\/lma\/" rel="canonical"\/>/);
  assert.match(page, /<script src="\.\.\/assets\/js\/lma\.js\?v=[\w-]+" type="module"><\/script>/);
  const script = await read('assets/js/lma.js');
  assert.match(script, /from '\/lma\/runtime\/client\.js\?v=lma-shared-1'/);
  for (const match of script.matchAll(/\$\('#([\w-]+)'\)/g)) {
    assert.match(page, new RegExp(`id="${match[1]}"`), `Missing #${match[1]}`);
  }
});

test('every page with the site menu lists LMA under tools', async () => {
  const withMenu = [];
  for (const path of await pages()) {
    const html = await read(path);
    const tools = html.match(/<div aria-label="tools" class="menu-panel"[\s\S]*?<\/div>\s*<\/div>/)?.[0];
    if (!tools) continue;
    withMenu.push(path);
    assert.match(tools, /<a href="\/editor\/">\s*Zed\s*<\/a>\s*<a href="\/lma\/">\s*LMA\s*<\/a>/, path);
  }
  assert.ok(withMenu.includes('index.html') && withMenu.includes('lma/index.html'));
  assert.match(await read('sitemap.xml'), /https:\/\/gideoncox\.com\/lma\//);
});

test('Zed loads the LMA tool’s runtime instead of a copy', async () => {
  assert.equal(await exists('editor/runtime/lma'), false);
  const services = await read('assets/js/zed/startup-services.js');
  assert.match(services, /import\('\/lma\/runtime\/client\.js\?v=lma-shared-1'\)/);
  assert.match(services, /new Worker\('\/editor\/runtime\/lma-worker\.js\?v=lma-shared-1', \{ type: 'module' \}\)/);
  // The worker entry stays in the isolation worker's scope and only forwards to the tool.
  const entry = (await read('editor/runtime/lma-worker.js')).replace(/^\/\/.*\n/gm, '').trim();
  assert.equal(entry, "import '/lma/runtime/worker.js?v=lma-shared-1';");
  assert.match(await read('editor/isolation-worker.js'), /\/\^\\\/lma\\\/runtime\\\/\[\\w\.-\]\+\\\.\(\?:js\|mjs\)\$\//);
});

test('the recommended preset installs like a Hub file with its pinned revision', async t => {
  const preset = presetModel('agent');
  assert.equal(preset.id, 'agent');
  assert.equal(preset.name, 'Qwen3 0.6B');
  assert.match(preset.revision, /^[a-f0-9]{40}$/);
  assert.throws(() => presetModel('missing'), /Unknown model preset/);

  const entries = new Map();
  const cache = {
    async put(url, response) {
      let size = 0;
      for await (const chunk of response.body) size += chunk.length;
      assert.equal(size, preset.bytes);
      entries.set(url, new Response(null, { headers: response.headers }));
    },
    async match(url) { return entries.get(url.url ?? url)?.clone(); },
    async keys() { return [...entries.keys()].map(url => new Request(url)); },
    async delete(url) { return entries.delete(url); },
  };
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: async () => cache } });
  t.after(() => delete globalThis.caches);
  // Stream the pinned size without holding a whole model in memory.
  const chunk = new Uint8Array(1 << 20);
  t.mock.method(globalThis, 'fetch', async address => {
    assert.equal(address, `https://huggingface.co/${preset.repository}/resolve/${preset.revision}/${preset.filename}`);
    let sent = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        const part = chunk.slice(0, Math.min(chunk.length, preset.bytes - sent));
        if (!sent) part.set(new TextEncoder().encode('GGUF'));
        sent += part.length;
        controller.enqueue(part);
        if (sent === preset.bytes) controller.close();
      },
    }));
  });
  await installModel(preset);
  assert.deepEqual((await installedModels()).map(({ id, name }) => [id, name]), [['agent', 'Qwen3 0.6B']]);
});
