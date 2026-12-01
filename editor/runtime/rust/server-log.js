// Keep a few lines for Zed's failure notification. A single native error can
// include an entire LSP message, including the serialized Cargo project graph.
const MAX_LINE = 320;
const MAX_LINES = 4;

export class RustServerLog {
  decoder = new TextDecoder();
  lines = [];
  current = '';
  panicked = false;

  write(bytes) {
    const text = this.decoder.decode(bytes, { stream: true });
    const parts = text.split('\n');
    for (const [index, part] of parts.entries()) {
      this.current += part.slice(0, MAX_LINE - this.current.length);
      if (this.current.includes('thread caused non-unwinding panic')) this.panicked = true;
      if (index + 1 < parts.length) {
        const line = this.current.trim();
        if (line) {
          this.lines.push(line);
          if (this.lines.length > MAX_LINES) this.lines.shift();
        }
        this.current = '';
      }
    }
  }

  failure(summary) {
    const detail = [...this.lines, this.current.trim()].filter(Boolean).join('\n');
    return detail ? summary + '\n' + detail : summary;
  }
}
