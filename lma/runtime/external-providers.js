import { compactProjectTool } from './qwen-tools.js?v=desktop-tools-1';

export const PROVIDER_PRESETS = Object.freeze({
  openai: Object.freeze({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    keyPlaceholder: 'sk-...',
    models: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'o3-mini'],
  }),
  anthropic: Object.freeze({
    id: 'anthropic',
    name: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    keyPlaceholder: 'sk-ant-...',
    models: [],
  }),
  gemini: Object.freeze({
    id: 'gemini',
    name: 'Google Gemini',
    kind: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyPlaceholder: 'AIza...',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash'],
  }),
  openrouter: Object.freeze({
    id: 'openrouter',
    name: 'OpenRouter',
    kind: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyPlaceholder: 'sk-or-...',
    models: ['openai/gpt-4.1', 'google/gemini-2.5-pro', 'deepseek/deepseek-r1', 'meta-llama/llama-3.3-70b-instruct'],
  }),
  github: Object.freeze({
    id: 'github',
    name: 'GitHub Models',
    kind: 'openai',
    baseUrl: 'https://models.github.ai/inference',
    keyPlaceholder: 'GitHub token (uses Sign in with GitHub)',
    models: ['openai/gpt-4.1', 'openai/gpt-4o', 'openai/o4-mini', 'meta/llama-4-scout-17b-16e-instruct'],
  }),
  groq: Object.freeze({
    id: 'groq',
    name: 'Groq',
    kind: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    keyPlaceholder: 'gsk_...',
    models: ['llama-3.3-70b-versatile', 'qwen-qwq-32b', 'llama-3.1-8b-instant'],
  }),
  xai: Object.freeze({
    id: 'xai',
    name: 'xAI',
    kind: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    keyPlaceholder: 'xai-...',
    models: ['grok-3', 'grok-3-mini', 'grok-2-latest'],
  }),
  custom: Object.freeze({
    id: 'custom',
    name: 'Custom OpenAI-Compatible',
    kind: 'openai',
    baseUrl: '',
    keyPlaceholder: 'Optional API key',
    models: [],
  }),
});

export function validateProviderUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Enter a provider URL.');
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error('Enter a valid provider URL.'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('External providers require HTTPS (HTTP is only allowed on localhost).');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Provider URL cannot contain credentials, query strings, or fragments.');
  }
  return url.href.replace(/\/+$/, '');
}

export function isExternalUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return url.protocol === 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

export function detectPresetByUrl(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'api.anthropic.com') return PROVIDER_PRESETS.anthropic;
    if (host === 'api.openai.com') return PROVIDER_PRESETS.openai;
    if (host === 'generativelanguage.googleapis.com') return PROVIDER_PRESETS.gemini;
    if (host === 'openrouter.ai') return PROVIDER_PRESETS.openrouter;
    if (host === 'models.github.ai' || host === 'models.inference.ai.azure.com') return PROVIDER_PRESETS.github;
    if (host === 'api.groq.com') return PROVIDER_PRESETS.groq;
    if (host === 'api.x.ai') return PROVIDER_PRESETS.xai;
  } catch { /* ignore */ }
  return PROVIDER_PRESETS.custom;
}

function openaiChatBody(modelId, options) {
  const tools = (options.tools ?? []).map(compactProjectTool);
  const messages = (options.messages ?? []).map(msg => {
    if (msg.role === 'tool') return { role: 'tool', content: msg.content, tool_call_id: msg.toolCallId };
    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      return {
        role: 'assistant',
        content: msg.content || null,
        tool_calls: msg.toolCalls.map(({ id, name, arguments: args }) => ({
          id,
          type: 'function',
          function: { name, arguments: JSON.stringify(args ?? {}) },
        })),
      };
    }
    return { role: msg.role, content: msg.content };
  });
  return {
    model: modelId,
    messages,
    ...(tools.length ? { tools, tool_choice: options.toolChoice ?? 'auto' } : {}),
    ...(Number.isFinite(options.temperature) ? { temperature: options.temperature } : {}),
    ...(Number.isInteger(options.maxTokens) ? { max_tokens: options.maxTokens } : {}),
    ...(options.stop?.length ? { stop: options.stop } : {}),
    stream: true,
    stream_options: { include_usage: true },
  };
}

function anthropicChatBody(modelId, options) {
  const systemParts = [];
  const messages = [];
  for (const msg of options.messages ?? []) {
    if (msg.role === 'system') {
      if (msg.content) systemParts.push(msg.content);
      continue;
    }
    if (msg.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: msg.toolCallId, content: msg.content ?? '' };
      const prev = messages.at(-1);
      if (prev?.role === 'user' && Array.isArray(prev.content)) prev.content.push(block);
      else messages.push({ role: 'user', content: [block] });
      continue;
    }
    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      const content = [];
      if (msg.content) content.push({ type: 'text', text: msg.content });
      for (const call of msg.toolCalls) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments ?? {} });
      }
      messages.push({ role: 'assistant', content });
      continue;
    }
    const content = msg.content ?? '';
    const prev = messages.at(-1);
    if (prev?.role === msg.role && typeof prev.content === 'string') {
      prev.content = prev.content ? `${prev.content}\n\n${content}` : content;
    } else {
      messages.push({ role: msg.role, content });
    }
  }
  const tools = (options.tools ?? []).map(tool => {
    const fn = compactProjectTool(tool).function;
    return {
      name: fn.name,
      description: fn.description || '',
      input_schema: fn.parameters || { type: 'object', properties: {} },
    };
  });
  return {
    model: modelId,
    max_tokens: Number.isInteger(options.maxTokens) ? options.maxTokens : 1024,
    ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
    messages,
    ...(tools.length ? { tools } : {}),
    ...(Number.isFinite(options.temperature) ? { temperature: Math.min(1, Math.max(0, options.temperature)) } : {}),
    ...(options.stop?.length ? { stop_sequences: options.stop } : {}),
    stream: true,
  };
}

async function readErrorMessage(response, fallback) {
  const body = await response.json().catch(() => null);
  const msg = body?.error?.message ?? body?.message;
  return typeof msg === 'string' && msg.trim() ? msg.trim() : `${fallback} (HTTP ${response.status}).`;
}

export class ExternalProviders {
  constructor(receive, fetcher = (...args) => globalThis.fetch(...args)) {
    this.receive = receive;
    this.fetcher = fetcher;
    this.connections = new Map(); // providerKey -> { id, name, kind, baseUrl, key, models: string[] }
    this.active = new Map(); // requestId -> AbortController
  }

  listPresets() {
    return Object.values(PROVIDER_PRESETS).map(p => ({ ...p, models: [...p.models] }));
  }

  listConnected() {
    return [...this.connections.values()].map(({ id, name, kind, baseUrl, models }) => ({
      id, name, kind, baseUrl, models: [...models],
    }));
  }

  allModelIds() {
    const out = [];
    for (const conn of this.connections.values()) {
      for (const model of conn.models) out.push(`${conn.id}/${model}`);
    }
    return out;
  }

  hasModel(qualifiedId) {
    return Boolean(this.resolveModel(qualifiedId));
  }

  resolveModel(qualifiedId) {
    if (typeof qualifiedId !== 'string') return null;
    const slash = qualifiedId.indexOf('/');
    if (slash > 0) {
      const pid = qualifiedId.slice(0, slash);
      const model = qualifiedId.slice(slash + 1);
      const conn = this.connections.get(pid);
      if (conn && conn.models.includes(model)) return { conn, model };
    }
    // Also allow matching bare model ID if unambiguous
    for (const conn of this.connections.values()) {
      if (conn.models.includes(qualifiedId)) return { conn, model: qualifiedId };
    }
    return null;
  }

  async connect({ provider, url, key = '', customModel = '' } = {}) {
    const preset = provider && Object.hasOwn(PROVIDER_PRESETS, provider)
      ? PROVIDER_PRESETS[provider]
      : detectPresetByUrl(url || '');
    const baseUrl = validateProviderUrl(url || preset.baseUrl);
    const id = preset.id === 'custom' ? `custom:${new URL(baseUrl).host}` : preset.id;
    const kind = preset.kind;
    const token = String(key ?? '').trim();

    if (kind === 'anthropic' && !token) {
      throw new Error('Anthropic requires an API key.');
    }

    let models = [];
    if (customModel && customModel.trim()) {
      models = [customModel.trim()];
    } else {
      models = await this.discoverModels({ kind, baseUrl, key: token, fallback: preset.models });
    }
    if (!models.length) {
      throw new Error('Connected, but no models were returned. Enter a model ID to use.');
    }

    const connection = { id, name: preset.name, kind, baseUrl, key: token, models };
    this.connections.set(id, connection);
    return {
      provider: { id, name: preset.name, kind, baseUrl, models: [...models] },
      models: models.map(m => `${id}/${m}`),
    };
  }

  async discoverModels({ kind, baseUrl, key, fallback = [] }) {
    const headers = {};
    let endpoint = `${baseUrl}/models`;
    if (kind === 'anthropic') {
      headers['x-api-key'] = key;
      headers['anthropic-version'] = '2023-06-01';
      headers['anthropic-dangerous-direct-browser-access'] = 'true';
    } else if (key) {
      headers.Authorization = `Bearer ${key}`;
    }
    if (baseUrl.includes('models.github.ai')) {
      endpoint = 'https://models.github.ai/catalog/models';
    }
    try {
      const response = await this.fetcher(endpoint, {
        headers,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(12_000),
      });
      if (response.status === 401 || response.status === 403) {
        throw new Error(await readErrorMessage(response, 'Authentication failed'));
      }
      if (!response.ok) {
        if (fallback.length) return [...fallback];
        throw new Error(await readErrorMessage(response, 'Provider request failed'));
      }
      const data = await response.json().catch(() => null);
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      const ids = list
        .map(item => item?.id)
        .filter(id => typeof id === 'string' && id.length > 0 && id.length <= 256);
      if (ids.length) {
        // Put curated preset models first when present, then up to 60 discovered models.
        const preferred = fallback.filter(m => ids.includes(m));
        const rest = ids.filter(m => !preferred.includes(m));
        return [...preferred, ...rest].slice(0, 60);
      }
      return [...fallback];
    } catch (error) {
      if (error.message?.includes('Authentication') || error.message?.includes('HTTP 401') || error.message?.includes('HTTP 403')) {
        throw error;
      }
      if (fallback.length && error.name !== 'TimeoutError') return [...fallback];
      throw new Error(`Could not reach ${new URL(baseUrl).host}. ${error.message || 'Check your API key, endpoint URL, and CORS settings.'}`);
    }
  }

  disconnect(providerId) {
    if (providerId) {
      this.connections.delete(providerId);
    } else {
      this.connections.clear();
    }
  }

  cancel(id) {
    const controller = this.active.get(id);
    if (!controller) return false;
    controller.abort();
    this.active.delete(id);
    return true;
  }

  emit(id, payload) {
    this.receive(id, JSON.stringify(payload));
  }

  start(id, options) {
    const target = this.resolveModel(options.desktopModel ?? options.externalModel);
    if (!target) throw new Error('Connect an external AI provider first.');
    const controller = new AbortController();
    this.active.set(id, controller);
    const task = target.conn.kind === 'anthropic'
      ? this.streamAnthropic(id, target.conn, target.model, options, controller.signal)
      : this.streamOpenAi(id, target.conn, target.model, options, controller.signal);
    task
      .catch(error => {
        if (!controller.signal.aborted) this.emit(id, { error: error.message || 'External provider failed.' });
      })
      .finally(() => {
        this.active.delete(id);
      });
  }

  async streamOpenAi(id, conn, modelId, options, signal) {
    const headers = { 'Content-Type': 'application/json' };
    if (conn.key) headers.Authorization = `Bearer ${conn.key}`;
    const response = await this.fetcher(`${conn.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(openaiChatBody(modelId, options)),
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    });
    if (!response.ok) throw new Error(await readErrorMessage(response, `${conn.name} request failed`));
    if (!response.body) throw new Error(`${conn.name} did not return a response stream.`);

    let buffer = '';
    const calls = new Map();
    let finishReason = 'stop';
    let usage = {};
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          if (signal.aborted) return;
          for (const index of [...calls.keys()].sort((a, b) => a - b)) {
            const call = calls.get(index);
            if (!call?.name) continue;
            let args = {};
            try { args = JSON.parse(call.arguments || '{}'); } catch { args = {}; }
            this.emit(id, { toolCall: { id: call.id || crypto.randomUUID(), name: call.name, arguments: args } });
          }
          this.emit(id, {
            done: true,
            finishReason: calls.size ? 'tool_calls' : finishReason,
            promptTokens: usage.prompt_tokens,
            completionTokens: usage.completion_tokens,
          });
          return;
        }
        if (!data) continue;
        const event = JSON.parse(data);
        if (event.error) throw new Error(event.error.message || `${conn.name} error.`);
        const choice = event.choices?.[0];
        if (choice?.delta?.content) this.emit(id, { text: choice.delta.content });
        for (const delta of choice?.delta?.tool_calls ?? []) {
          const idx = delta.index ?? 0;
          const entry = calls.get(idx) ?? { id: '', name: '', arguments: '' };
          entry.id += delta.id ?? '';
          entry.name += delta.function?.name ?? '';
          entry.arguments += delta.function?.arguments ?? '';
          calls.set(idx, entry);
        }
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (event.usage) usage = event.usage;
      }
    }
    if (!signal.aborted) {
      this.emit(id, { done: true, finishReason, promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens });
    }
  }

  async streamAnthropic(id, conn, modelId, options, signal) {
    const response = await this.fetcher(`${conn.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': conn.key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify(anthropicChatBody(modelId, options)),
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    });
    if (!response.ok) throw new Error(await readErrorMessage(response, 'Anthropic request failed'));
    if (!response.body) throw new Error('Anthropic did not return a response stream.');

    let buffer = '';
    const toolBlocks = new Map();
    let finishReason = 'stop';
    let promptTokens = 0;
    let completionTokens = 0;

    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        const event = JSON.parse(raw);
        if (event.type === 'error') throw new Error(event.error?.message || 'Anthropic stream error.');
        if (event.type === 'message_start') {
          promptTokens = event.message?.usage?.input_tokens ?? 0;
        } else if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
          toolBlocks.set(event.index, {
            id: event.content_block.id,
            name: event.content_block.name,
            arguments: '',
          });
        } else if (event.type === 'content_block_delta') {
          if (event.delta?.type === 'text_delta' && event.delta.text) {
            this.emit(id, { text: event.delta.text });
          } else if (event.delta?.type === 'input_json_delta' && toolBlocks.has(event.index)) {
            toolBlocks.get(event.index).arguments += event.delta.partial_json ?? '';
          }
        } else if (event.type === 'content_block_stop' && toolBlocks.has(event.index)) {
          const block = toolBlocks.get(event.index);
          toolBlocks.delete(event.index);
          let args = {};
          try { args = JSON.parse(block.arguments || '{}'); } catch { args = {}; }
          this.emit(id, { toolCall: { id: block.id, name: block.name, arguments: args } });
        } else if (event.type === 'message_delta') {
          completionTokens = event.usage?.output_tokens ?? completionTokens;
          if (event.delta?.stop_reason === 'max_tokens') finishReason = 'length';
          else if (event.delta?.stop_reason === 'tool_use') finishReason = 'tool_calls';
          else if (event.delta?.stop_reason) finishReason = 'stop';
        } else if (event.type === 'message_stop') {
          if (!signal.aborted) {
            this.emit(id, { done: true, finishReason, promptTokens, completionTokens });
          }
          return;
        }
      }
    }
    if (!signal.aborted) {
      this.emit(id, { done: true, finishReason, promptTokens, completionTokens });
    }
  }
}
