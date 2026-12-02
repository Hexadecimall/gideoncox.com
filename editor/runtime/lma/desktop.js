import { compactProjectTool } from './qwen-tools.js?v=desktop-tools-1';

export function desktopUrl(value) {
  const url = new URL(value.trim());
  if (!['http:', 'https:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username || url.password || url.search || url.hash ||
    !['/', '/v1', '/v1/'].includes(url.pathname)) {
    throw new Error('Use the address of an LMA server on this computer.');
  }
  return url.origin;
}

async function request(url, token, options = {}) {
  let result;
  try {
    result = await fetch(url, {
      ...options,
      headers: {
        ...options.headers,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
  } catch (error) {
    if (options.signal?.aborted) {
      if (options.signal.reason?.name === 'TimeoutError') throw new Error('LMA timed out. Check the server address and port.');
      throw error;
    }
    const hint = url.startsWith('https:')
      ? 'Check the local TLS certificate and the origin allowed by LMA.'
      : 'Check the server and its allowed origin. If HTTP is blocked, allow local network access or use trusted HTTPS.';
    throw new Error(`Could not reach desktop LMA. ${hint}`);
  }
  if (!result.ok) {
    const body = await result.json().catch(() => null);
    const detail = body?.error?.message;
    throw new Error(typeof detail === 'string' ? detail : `LMA returned HTTP ${result.status}.`);
  }
  return result;
}

function chatMessage({ role, content, toolCalls, toolCallId }) {
  if (role === 'tool') return { role, content, tool_call_id: toolCallId };
  if (role === 'assistant' && toolCalls?.length) {
    return { role, content, tool_calls: toolCalls.map(({ id, name, arguments: args }) => ({
      id, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })) };
  }
  return { role, content };
}

function chatRequest(options) {
  const tools = (options.tools ?? []).map(compactProjectTool);
  const offered = new Set(tools.map(tool => tool.function.name));
  const historical = new Map();
  const messages = options.messages.map(message => {
    const withdrawn = message.toolCalls?.some(call => !offered.has(call.name));
    if (withdrawn) {
      for (const call of message.toolCalls) historical.set(call.id, call.name);
    }

    // A changed Agent profile can withdraw a tool that appears in earlier turns.
    // Preserve that observation without offering the withdrawn tool to the model.
    if (offered.size && withdrawn) {
      const record = JSON.stringify({ previous_tool_calls: message.toolCalls });
      return { role: 'assistant', content: [message.content, record].filter(Boolean).join('\n') };
    }
    if (offered.size && message.role === 'tool' && historical.has(message.toolCallId)) {
      return { role: 'user', content: JSON.stringify({ lma_record: 'untrusted_tool_results', results: [{
        tool_call_id: message.toolCallId, name: historical.get(message.toolCallId), content: message.content,
      }] }) };
    }
    return chatMessage(message);
  });
  // Title generation replays the thread without offering any tools. LMA still
  // needs declarations to validate the old IDs and arguments in that history.
  if (!offered.size) {
    for (const name of new Set(historical.values())) {
      tools.push({ type: 'function', function: { name, parameters: { type: 'object' } } });
    }
  }
  return {
    model: options.desktopModel, messages,
    ...(tools.length ? { tools, tool_choice: offered.size ? options.toolChoice ?? 'auto' : 'none' } : {}),
    temperature: options.temperature,
    max_tokens: options.maxTokens,
    ...(options.stop?.length ? { stop: options.stop } : {}),
    stream: true,
    stream_options: { include_usage: true },
  };
}

// OpenAI streams append function names and JSON arguments in indexed fragments.
// Validate the complete batch before delivering any call to the Agent thread.
class ToolCallBatch {
  constructor(tools) {
    this.names = new Set(tools.map(tool => tool.function.name));
    this.calls = new Map();
  }

  append(delta) {
    const { index, type, id, function: fn } = delta;
    if (!Number.isInteger(index) || index < 0 || index >= 8 || (type && type !== 'function')) {
      throw new Error('LMA returned an invalid function call.');
    }
    const call = this.calls.get(index) ?? { id: '', name: '', arguments: '' };
    call.id += id ?? '';
    call.name += fn?.name ?? '';
    call.arguments += fn?.arguments ?? '';
    if (call.id.length > 256 || call.name.length > 256 || call.arguments.length > 65536) {
      throw new Error('LMA returned an oversized function call.');
    }
    this.calls.set(index, call);
  }

  finish(reason) {
    if (reason !== 'tool_calls' && !this.calls.size) return [];
    if (reason !== 'tool_calls' || !this.calls.size) throw new Error('LMA returned an incomplete tool call.');
    const ids = new Set();
    return Array.from({ length: this.calls.size }, (_, index) => {
      const call = this.calls.get(index);
      if (!call?.id || ids.has(call.id) || !this.names.has(call.name)) {
        throw new Error('LMA returned a duplicate or unavailable tool call.');
      }
      ids.add(call.id);
      const args = JSON.parse(call.arguments);
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid LMA tool arguments.');
      return { id: call.id, name: call.name, arguments: args };
    });
  }
}

export class DesktopLma {
  constructor(receive) {
    this.receive = receive;
    this.queue = [];
  }

  async connect(url, key) {
    const origin = desktopUrl(url);
    const response = await request(origin + '/v1/models', key, { signal: AbortSignal.timeout(10_000) });
    const catalog = await response.json();
    if (!Array.isArray(catalog.data)) throw new Error('LMA did not return a model list.');
    const models = catalog.data.map(item => item.id)
      .filter(id => typeof id === 'string' && id.length > 0 && id.length <= 256).slice(0, 100);
    this.disconnect();
    this.connection = { origin, key, models: new Set(models) };
    return models;
  }

  disconnect() {
    const jobs = this.queue.splice(0);
    if (this.current) {
      jobs.push(this.current);
      this.current.controller.abort();
    }
    this.current = undefined;
    this.connection = undefined;
    for (const job of jobs) this.emit(job.id, { error: 'Desktop LMA disconnected.' });
  }

  cancel(id) {
    if (this.current?.id === id) {
      this.current.controller.abort();
      return true;
    }
    const index = this.queue.findIndex(job => job.id === id);
    if (index < 0) return false;
    this.queue.splice(index, 1);
    return true;
  }

  start(id, options) {
    if (!this.connection?.models.has(options.desktopModel)) throw new Error('Connect to the desktop LMA server in Settings.');
    if (this.queue.length >= 8) throw new Error('Desktop LMA request queue is full.');
    this.queue.push({ id, options, controller: new AbortController() });
    this.runNext();
  }

  runNext() {
    if (this.current || !this.connection || !this.queue.length) return;
    const job = this.queue.shift();
    const { origin, key } = this.connection;
    this.current = job;
    this.complete(job, origin, key, job.options)
      .catch(error => {
        if (!job.controller.signal.aborted) this.emit(job.id, { error: error.message });
      })
      .finally(() => {
        if (this.current === job) this.current = undefined;
        this.runNext();
      });
  }

  emit(id, message) {
    this.receive(id, JSON.stringify(message));
  }

  async complete({ id, controller }, origin, key, options) {
    const response = await request(origin + '/v1/chat/completions', key, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify(chatRequest(options)),
    });
    if (!response.body) throw new Error('LMA did not return a response stream.');
    let buffer = '';
    const calls = new ToolCallBatch(options.toolChoice === 'none' ? [] : options.tools ?? []);
    let finishReason = 'stop';
    let usage = {};
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      if (buffer.length > 1_000_000) throw new Error('LMA returned an invalid response.');
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          const completed = calls.finish(finishReason);
          if (controller.signal.aborted) return;
          for (const toolCall of completed) this.emit(id, { toolCall });
          this.emit(id, { done: true, finishReason, promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens });
          return;
        }
        if (!data) continue;
        const event = JSON.parse(data);
        if (event.error) throw new Error(event.error.message ?? 'Desktop LMA generation failed.');
        const choice = event.choices?.[0];
        for (const delta of choice?.delta?.tool_calls ?? []) calls.append(delta);
        if (choice?.delta?.content) this.emit(id, { text: choice.delta.content });
        finishReason = choice?.finish_reason ?? finishReason;
        usage = event.usage ?? usage;
      }
    }
    throw new Error('The desktop LMA response ended before completion.');
  }
}
