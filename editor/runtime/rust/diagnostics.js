const encoder = new TextEncoder();

export async function sourceDigest(source) {
  const bytes = typeof source === 'string' ? encoder.encode(source) : source;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function fileUri(path) {
  return 'file://' + path.split('/').map(encodeURIComponent).join('/');
}

export function filePath(uri) {
  const url = new URL(uri);
  return decodeURIComponent(url.pathname);
}

function diagnosticKey({ range, code, message }) {
  return JSON.stringify([range.start.line, range.start.character, range.end.line, range.end.character, code ?? message]);
}

export function comparePosition(left, right) {
  return left.line - right.line || left.character - right.character;
}

/** Keep the compiler's results and rust-analyzer's own diagnostics independent. */
export class RustDiagnostics {
  constructor(publish, currentSource, version) {
    this.publish = publish;
    this.currentSource = currentSource;
    this.version = version;
    this.compiler = new Map();
    this.analyzer = new Map();
    this.revision = 0;
  }

  initialize() {
    this.initialized = true;
    for (const uri of this.compiler.keys()) this.send(uri);
  }

  fromAnalyzer(message) {
    const { uri: original, diagnostics } = message.params;
    const uri = fileUri(filePath(original));
    if (diagnostics.length) this.analyzer.set(uri, message.params);
    else this.analyzer.delete(uri);
    if (this.compiler.has(uri) && this.initialized) this.send(uri);
    else this.publish(message);
  }

  async replace(files) {
    const revision = ++this.revision;
    const results = await Promise.all(files.map(async ({ path, digest, items }) => {
      const uri = fileUri(path);
      const source = this.currentSource(uri);
      if (source === undefined || await sourceDigest(source) !== digest) return null;
      return [uri, { digest, items }, source];
    }));
    if (this.revision !== revision) return;
    const changed = new Set(this.compiler.keys());
    this.compiler.clear();
    for (const result of results) {
      if (!result) continue;
      const [uri, diagnostics, source] = result;
      if (source !== this.currentSource(uri)) continue;
      this.compiler.set(uri, diagnostics);
      changed.add(uri);
    }
    if (this.initialized) for (const uri of changed) this.send(uri);
  }

  invalidate(uri) {
    if (!this.compiler.delete(uri) || !this.initialized) return;
    this.send(uri);
    for (const [other, { items }] of this.compiler) {
      if (items.some(item => item.links?.some(link => link.uri === uri))) this.send(other);
    }
  }

  async verify(uri) {
    const diagnostics = this.compiler.get(uri);
    if (!diagnostics) return;
    const source = this.currentSource(uri);
    const digest = source === undefined ? undefined : await sourceDigest(source);
    if (this.compiler.get(uri) === diagnostics && source === this.currentSource(uri)) {
      if (digest !== diagnostics.digest) this.invalidate(uri);
    }
  }

  async quickFixes({ textDocument, range, context }) {
    if (context?.only?.length && !context.only.some(kind => kind === '' || kind === 'quickfix')) return [];
    const uri = fileUri(filePath(textDocument.uri));
    const result = this.compiler.get(uri);
    if (!result || !range) return [];
    const snapshots = new Map();
    const snapshot = target => {
      if (!snapshots.has(target)) {
        const source = this.currentSource(target);
        snapshots.set(target, { source, version: this.version(target),
          digest: source === undefined ? undefined : sourceDigest(source) });
      }
      return snapshots.get(target);
    };
    const matches = item => comparePosition(item.range.start, range.end) <= 0
      && comparePosition(range.start, item.range.end) <= 0;
    const items = result.items.filter(item => item.fixes?.length && matches(item));
    if (!items.length || await snapshot(uri).digest !== result.digest) return [];
    const actions = new Map();
    for (const item of items) {
      const diagnostic = this.toLsp(item);
      for (const { title, files } of item.fixes) {
        const documentChanges = await Promise.all(files.map(async ({ path, digest, edits }) => {
          const target = fileUri(path);
          const current = snapshot(target);
          if (await current.digest !== digest) return null;
          return { textDocument: { uri: target, version: current.version ?? null }, edits };
        }));
        if (documentChanges.some(change => !change)) continue;
        actions.set(JSON.stringify([title, documentChanges]), {
          title, kind: 'quickfix', diagnostics: [diagnostic], edit: { documentChanges },
        });
      }
    }
    if (this.compiler.get(uri) !== result || [...snapshots].some(([path, previous]) =>
      previous.source !== this.currentSource(path) || previous.version !== this.version(path))) return [];
    return [...actions.values()];
  }

  toLsp({ fixes, links, ...item }) {
    const related = links?.filter(link => this.compiler.get(link.uri)?.digest === link.digest);
    if (related?.length) item.relatedInformation = related.map(({ uri, range, message }) => ({
      location: { uri, range }, message,
    }));
    // A supporting hint is valid only while its original problem is present.
    if (item.severity === 4 && links && !related?.length) return null;
    return item;
  }

  send(uri) {
    const version = this.version(uri);
    const native = this.analyzer.get(uri);
    const analyzerItems = native && (version === undefined || native.version === undefined || native.version === version)
      ? native.diagnostics : [];
    // Several entry points can compile the same module and report the same problem.
    const compilerReports = new Map();
    for (const report of this.compiler.get(uri)?.items ?? []) {
      const item = this.toLsp(report);
      if (!item) continue;
      compilerReports.set(JSON.stringify([diagnosticKey(item), item.message, item.source, item.severity]), item);
    }
    const compilerItems = [...compilerReports.values()];
    const keys = new Set(compilerItems.filter(item => item.severity !== 4).map(diagnosticKey));
    this.publish({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
      uri, version: version ?? native?.version,
      diagnostics: [...compilerItems, ...analyzerItems.filter(item => !keys.has(diagnosticKey(item)))],
    } });
  }
}
