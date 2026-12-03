import { MAX_TOOL_BYTES } from './cargo-imports.js?v=registry-1';

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

function compilerMessage(line) {
  line = line.trimStart();
  if (!line.startsWith('{')) return null;
  try {
    const message = JSON.parse(line);
    return typeof message?.$message_type === 'string' ? message : null;
  } catch { return null; }
}

function recordDiagnostic(message, directory, diagnostics) {
  if (diagnostics.length >= 400 || message?.$message_type !== 'diagnostic'
    || !message.spans?.some(span => span.is_primary)) return;
  const { level, code, spans, children, message: text } = message;
  diagnostics.push({ directory, message: { level, code: { code: code?.code }, spans, children, message: text } });
}

export function collectDiagnostics(stderr, directory, diagnostics, onArtifact) {
  if (!stderr.length) return;
  for (const line of DECODER.decode(Uint8Array.from(stderr)).split('\n')) {
    if (diagnostics.length >= 400 && !onArtifact) break;
    const message = compilerMessage(line);
    if (message?.$message_type === 'artifact') onArtifact?.(message);
    else recordDiagnostic(message, directory, diagnostics);
  }
}

export function rustTerminalOutput(output, directory, diagnostics) {
  const decoder = new TextDecoder();
  let pending = '';
  let reportedError = false;
  function forward(line, ending) {
    const message = compilerMessage(line);
    if (message?.$message_type === 'diagnostic' && message.level === 'error') reportedError = true;
    if (diagnostics) recordDiagnostic(message, directory, diagnostics);
    if (message?.$message_type === 'diagnostic' && typeof message.rendered === 'string') {
      output.write(ENCODER.encode(message.rendered));
    } else if (!['artifact', 'future_incompat'].includes(message?.$message_type)) {
      output.write(ENCODER.encode(line + ending));
    }
  }
  return {
    get reportedError() { return reportedError; },
    write(bytes) {
      const lines = (pending + decoder.decode(bytes, { stream: true })).split('\n');
      pending = lines.pop();
      for (const line of lines) forward(line, '\n');
      if (pending.length > MAX_TOOL_BYTES) {
        forward(pending, '');
        pending = '';
      }
    },
    finish() {
      pending += decoder.decode();
      if (pending) forward(pending, '');
    },
  };
}
