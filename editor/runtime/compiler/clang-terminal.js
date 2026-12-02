// Clang reports UTF-8 byte columns. Zed terminal links use one-based character columns.
const encoder = new TextEncoder();
const location = /^(\/[^\x00-\x1f]*?):(\d+):(\d+)(?=: (?:fatal error|error|warning|note|remark):)/;

const includeLocation = /^(In file included from | +from )(\/[^\x00-\x1f]+?):(\d+)(?=[:,]\s*$)/;

export function clangTerminal(output, files) {
  const sources = new Map(files);
  const lineStarts = new Map();
  const decoder = new TextDecoder();
  let pending = '';
  let passthrough = false;

  function sourceLink(match, path, row, column) {
    const bytes = sources.get(path);
    if (!bytes) return match;
    let starts = lineStarts.get(path);
    if (!starts) {
      starts = [0];
      for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) starts.push(i + 1);
      lineStarts.set(path, starts);
    }
    const start = starts[Number(row) - 1];
    const offset = start + Number(column) - 1;
    if (start === undefined || offset < start || offset > (starts[Number(row)] ?? bytes.length + 1) - 1) return match;
    let character = 1;
    for (let i = start; i < offset; i++) if ((bytes[i] & 0xc0) !== 0x80) character++;
    const uri = 'file://' + path.split('/').map(encodeURIComponent).join('/');
    return `\x1b]8;;${uri}:${row}:${character}\x1b\\${match}\x1b]8;;\x1b\\`;
  }

  function forward(line) {
    if (!passthrough) {
      line = line.replace(location, sourceLink).replace(includeLocation, (text, prefix, path, row) =>
        prefix + sourceLink(text.slice(prefix.length), path, row, 1));
    }
    output.write(encoder.encode(line));
  }

  return {
    write(bytes) {
      const lines = (pending + decoder.decode(bytes, { stream: true })).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        forward(line + '\n');
        passthrough = false;
      }
      // Source excerpts can contain arbitrarily long lines. Keep output streaming.
      if (pending.length > 8192) {
        forward(pending);
        pending = '';
        passthrough = true;
      }
    },
    finish() {
      pending += decoder.decode();
      if (pending) forward(pending);
      pending = '';
      passthrough = false;
    },
  };
}
