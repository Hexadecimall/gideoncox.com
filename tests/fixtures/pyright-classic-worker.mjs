// Load the shipped classic-worker entry point in the Node worker host.
import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';

const entry = new URL('../../editor/runtime/python/pyright-worker.js', import.meta.url);
globalThis.importScripts = specifier => {
  const url = new URL(specifier, entry);
  runInThisContext(readFileSync(url, 'utf8'), { filename: url.href });
};
await import(entry);
