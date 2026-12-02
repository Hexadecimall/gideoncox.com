import { comparePosition, fileUri, sourceDigest } from '../rust/diagnostics.js?v=related-1';

const decoder = new TextDecoder();
const levels = new Map([['error', 1], ['warning', 2]]);
const LIMIT = 400;

function workspacePath(path, sources, mount) {
  if (!path.startsWith(mount + '/')) return null;
  const parts = [];
  for (const part of path.slice(mount.length + 1).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  const relative = parts.join('/');
  return sources.has(relative) ? relative : null;
}

function spanPath(span, directory, sources, mount) {
  if (typeof span.file_name !== 'string') return null;
  const file = span.file_name;
  return workspacePath(file.startsWith('/') ? file : `${directory}/${file}`, sources, mount);
}

function position(lines, line, column) {
  if (!Number.isInteger(line) || !Number.isInteger(column) || line < 1 || column < 1 || line > lines.length) return null;
  // Rust's JSON columns count Unicode scalar values. Zed uses UTF-16 positions.
  const text = lines[line - 1];
  if (column > text.length + 1) return null;
  let character = column - 1;
  const firstSurrogate = text.search(/[\uD800-\uDBFF]/);
  if (firstSurrogate >= 0 && firstSurrogate < character) {
    character = firstSurrogate;
    for (let i = firstSurrogate; i < column - 1; i++) {
      if (character >= text.length) return null;
      character += text.codePointAt(character) > 0xffff ? 2 : 1;
    }
  }
  return { line: line - 1, character };
}

function spanRange(lines, span) {
  const start = position(lines, span.line_start, span.column_start);
  const end = position(lines, span.line_end, span.column_end);
  return start && end && comparePosition(start, end) <= 0 ? { start, end } : null;
}

function suggestions(children, sourceFile) {
  const fixes = [];
  for (const child of children ?? []) {
    if (fixes.length === 12) break;
    const spans = child.spans?.filter(span => span.suggested_replacement != null);
    if (!spans?.length || spans.length > 32 || typeof child.message !== 'string') continue;
    const files = new Map();
    for (const span of spans) {
      const file = span.suggestion_applicability === 'MachineApplicable' && sourceFile(span);
      const range = file && spanRange(file.lines, span);
      if (!range || typeof span.suggested_replacement !== 'string') {
        files.clear();
        break;
      }
      if (!files.has(file)) files.set(file, []);
      files.get(file).push({ range, newText: span.suggested_replacement });
    }
    if (!files.size) continue;
    if ([...files.values()].some(edits => {
      edits.sort((a, b) => comparePosition(a.range.start, b.range.start));
      return edits.some(({ range }, index) => index > 0 && comparePosition(edits[index - 1].range.end, range.start) > 0);
    })) continue;
    fixes.push({ title: child.message, files });
  }
  return fixes;
}

export async function cargoDiagnostics(cwd, files, messages, mount = '/workspace') {
  const sources = new Map(files.map(([path, bytes]) => [path.slice(cwd.length + 1), bytes]));
  const diagnostics = new Map();
  const sourceFiles = new Map();
  const sourceFile = path => {
    if (path && !sourceFiles.has(path)) {
      const bytes = sources.get(path);
      sourceFiles.set(path, { path: `${cwd}/${path}`, lines: decoder.decode(bytes).split(/\r?\n/),
        digest: sourceDigest(bytes) });
    }
    return sourceFiles.get(path);
  };
  function dependencyNoteFile(span, directory) {
    // WASI rustc can record paths from Cargo's "." preopen as absolute in crate metadata.
    // Named preopens take precedence. Only use a matching source excerpt for navigation.
    const path = span.file_name;
    if (mount !== '/workspace' || typeof path !== 'string' || !path.startsWith('/')
      || /^\/(?:workspace|build|sysroot|tmp|cargo-home|toolchain|rustc)(?:\/|$)/.test(path)
      || path.slice(1).split('/').some(part => !part || part === '.' || part === '..')
      || !Array.isArray(span.text) || !span.text.length
      || span.text.length !== span.line_end - span.line_start + 1) return null;
    const file = sourceFile(workspacePath(directory + path, sources, mount));
    if (!file || !span.text.every((line, i) => typeof line?.text === 'string'
      && line.text === file.lines[span.line_start - 1 + i])) return null;
    return file;
  }

  function locate(span, directory, related = false) {
    for (let depth = 0; span && depth < 8; depth++, span = span.expansion?.span) {
      const file = sourceFile(spanPath(span, directory, sources, mount))
        || (related && dependencyNoteFile(span, directory));
      const range = file && spanRange(file.lines, span);
      if (range) return { file, range };
    }
    return null;
  }

  function add(file, diagnostic) {
    if (!diagnostics.has(file)) diagnostics.set(file, []);
    diagnostics.get(file).push(diagnostic);
  }

  let count = 0;
  const hints = [];
  for (const { directory, message } of messages) {
    if (typeof directory !== 'string' || (directory !== mount && !directory.startsWith(mount + '/'))
      || !levels.has(message?.level) || typeof message.message !== 'string') continue;
    const spans = message.spans ?? [];
    const children = message.children ?? [];
    const links = [];
    function link(span, label) {
      if (!label || links.length >= 32) return;
      const location = locate(span, directory, true);
      if (location) links.push({ ...location, message: label });
    }
    for (const span of spans) if (!span.is_primary) link(span, span.label);
    const lines = [message.message];
    for (const child of children) {
      if (typeof child.message !== 'string') continue;
      const primary = child.spans?.find(span => span.is_primary);
      if (primary) link(primary, child.message);
      else if (!child.spans?.length) lines.push(child.message);
    }

    const code = typeof message.code?.code === 'string' ? message.code.code : undefined;
    const source = code?.startsWith('clippy::') ? 'clippy' : 'rustc';
    let fixes;
    for (const span of spans) {
      if (!span.is_primary) continue;
      const location = locate(span, directory);
      if (!location) continue;
      const { file, range } = location;
      const text = lines.length === 1 && span.label ? lines[0] + '\n' + span.label : lines.join('\n');
      fixes ??= suggestions(children, span => sourceFile(spanPath(span, directory, sources, mount)));
      add(file, { range, message: text, code, severity: levels.get(message.level), source, fixes, links });
      for (const related of links) {
        // Zed groups same-file notes itself. A cross-file hint also marks the declaration.
        if (related.file !== file && hints.length < LIMIT) hints.push([related.file, {
          range: related.range, message: related.message, code, severity: 4, source,
          links: [{ file, range, message: 'original diagnostic' }],
        }]);
      }
      if (++count >= LIMIT) break;
    }
    if (count >= LIMIT) break;
  }
  for (const [file, hint] of hints) add(file, hint);
  return Promise.all([...diagnostics].map(async ([file, items]) => ({
    path: file.path, digest: await file.digest, items: await Promise.all(items.map(async ({ fixes, links, ...item }) => {
      if (links?.length) item.links = await Promise.all(links.map(async ({ file, range, message }) => ({
        uri: fileUri(file.path), digest: await file.digest, range, message,
      })));
      if (fixes?.length) item.fixes = await Promise.all(fixes.map(async ({ title, files }) => ({
        title, files: await Promise.all([...files].map(async ([file, edits]) => ({
          path: file.path, digest: await file.digest, edits,
        }))),
      })));
      return item;
    })),
  })));
}
