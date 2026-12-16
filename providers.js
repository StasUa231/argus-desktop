/**
 * providers.js
 * ----------------------------------------------------------------------------
 * A single, provider-agnostic interface for talking to any supported AI backend.
 * Nothing else in the app should ever need to know which provider/model is active —
 * it just calls chatCompletion(config, messages) and gets back { ok, text, error }.
 *
 * Adding a new provider = adding one entry to MODEL_CATALOG and one small
 * request-builder function, then wiring it into the two switch statements below.
 * That's the whole extension point.
 * ----------------------------------------------------------------------------
 */

// Static model catalogs. OpenRouter and Ollama are populated live (see listModels);
// g4f is treated as a local OpenAI-compatible proxy (see note below).
const MODEL_CATALOG = {
  OpenAI: {
    models: [
      { id: 'gpt-5', label: 'GPT-5', context: 400000, costPerM: { in: 5, out: 15 } },
      { id: 'gpt-5-mini', label: 'GPT-5 Mini', context: 400000, costPerM: { in: 0.6, out: 2.4 } },
      { id: 'gpt-4.1', label: 'GPT-4.1', context: 1000000, costPerM: { in: 2, out: 8 } },
      { id: 'gpt-4o', label: 'GPT-4o', context: 128000, costPerM: { in: 2.5, out: 10 } },
      { id: 'gpt-4o-mini', label: 'GPT-4o Mini', context: 128000, costPerM: { in: 0.15, out: 0.6 } },
    ]
  },
  Anthropic: {
    models: [
      { id: 'claude-opus-4-8', label: 'Claude Opus', context: 200000, costPerM: { in: 15, out: 75 } },
      { id: 'claude-sonnet-5', label: 'Claude Sonnet', context: 200000, costPerM: { in: 3, out: 15 } },
      { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku', context: 200000, costPerM: { in: 0.8, out: 4 } },
    ]
  },
  Google: {
    models: [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', context: 1000000, costPerM: { in: 1.25, out: 10 } },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', context: 1000000, costPerM: { in: 0.3, out: 2.5 } },
    ]
  },
  DeepSeek: {
    models: [
      { id: 'deepseek-chat', label: 'DeepSeek Chat', context: 64000, costPerM: { in: 0.27, out: 1.1 } },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', context: 64000, costPerM: { in: 0.55, out: 2.19 } },
    ]
  },
  Groq: {
    models: [
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', context: 128000 },
      { id: 'deepseek-r1-distill-llama-70b', label: 'DeepSeek R1 Distill', context: 128000 },
      { id: 'qwen2.5-32b', label: 'Qwen 2.5 32B', context: 32000 },
      { id: 'mixtral-8x7b-32768', label: 'Mixtral 8x7B', context: 32768 },
    ]
  },
  OpenRouter: { models: [] }, // fetched live from OpenRouter's /models endpoint
  Ollama: { models: [] },     // detected live from the local Ollama daemon
  g4f: {
    models: [{ id: 'gpt-4o', label: 'GPT-4o (via g4f)', context: 128000 }],
    note: 'Experimental. g4f is a Python project — this connects to a local g4f OpenAI-compatible proxy (run `python -m g4f.api.run`, default http://localhost:1337), it is not run in-process.'
  },
};

// AI calls can legitimately take a while, but never forever.
const FETCH_TIMEOUT_MS = 90000;
function fetchWithTimeout(url, options){
  return fetch(url, { ...(options || {}), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}

function listStaticModels(provider){
  return (MODEL_CATALOG[provider] && MODEL_CATALOG[provider].models) || [];
}

/**
 * Live model discovery for providers that support it. Falls back to the
 * cached static catalog on any failure, per the "if not possible, use a
 * cached model list" requirement.
 */
async function listModels(config){
  const provider = config.provider;

  if (provider === 'TryFree'){
    try {
      const r = await fetchWithTimeout(`${(config.base_url || '').replace(/\/$/, '')}/models`);
      const data = await r.json();
      if (data.models && data.models.length) return data.models;
    } catch (e) { /* fall through to a safe default */ }
    return [{ id: 'deepseek/deepseek-chat:free', label: 'DeepSeek Chat' }];
  }

  if (provider === 'OpenRouter'){
    try {
      const r = await fetchWithTimeout('https://openrouter.ai/api/v1/models');
      const data = await r.json();
      const models = (data.data || []).map(m => ({ id: m.id, label: m.name || m.id, context: m.context_length }));
      if (models.length) return models;
    } catch (e) { /* fall through to cache */ }
    return listStaticModels('OpenRouter');
  }

  if (provider === 'Ollama'){
    try {
      const base = (config.base_url || 'http://localhost:11434').replace(/\/$/, '');
      const r = await fetchWithTimeout(`${base}/api/tags`);
      const data = await r.json();
      const models = (data.models || []).map(m => ({ id: m.name, label: m.name, context: null }));
      if (models.length) return models;
    } catch (e) { /* Ollama not running, or no models pulled yet */ }
    return [];
  }

  return listStaticModels(provider);
}

// ----------------------------------------------------------------------------
// Request builders — each returns { url, options } for a standard fetch() call.
// Groq, DeepSeek, OpenRouter, g4f, and Ollama's OpenAI-shim are all wire-compatible
// with the OpenAI chat/completions schema, so they share one builder.
// ----------------------------------------------------------------------------

function openAiCompatibleRequest(baseUrl, config, messages, tools){
  const body = {
    model: config.model,
    messages: [
      ...(config.system_prompt ? [{ role: 'system', content: config.system_prompt }] : []),
      ...messages
    ],
    temperature: config.temperature,
    top_p: config.top_p,
    max_tokens: config.max_tokens,
    presence_penalty: config.presence_penalty,
    frequency_penalty: config.frequency_penalty,
    stream: false, // streaming to the renderer is not wired up yet; see README
    ...(tools && tools.length ? { tools, tool_choice: 'auto' } : {})
  };
  return {
    url: `${baseUrl.replace(/\/$/, '')}/chat/completions`,
    options: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.api_key ? { Authorization: `Bearer ${config.api_key}` } : {})
      },
      body: JSON.stringify(body)
    }
  };
}

// Providers whose API is wire-compatible with OpenAI's function-calling format.
const OPENAI_COMPATIBLE_BASE_URLS = {
  OpenAI: 'https://api.openai.com/v1',
  DeepSeek: 'https://api.deepseek.com',
  Groq: 'https://api.groq.com/openai/v1',
  OpenRouter: 'https://openrouter.ai/api/v1',
};

/**
 * Real function-calling for providers that support it (OpenAI-compatible ones).
 * Returns the raw assistant message { role, content, tool_calls } so the caller
 * can execute any tool_calls and continue the conversation — same shape OpenAI's
 * API itself returns, so no translation needed on the renderer side.
 *
 * NOTE: not every model behind these providers actually supports tool calling —
 * some free/small models will ignore the tools param and just talk. That's a
 * model capability limit, not something this function can work around.
 */
async function chatWithTools(config, messages, tools){
  const baseUrl = OPENAI_COMPATIBLE_BASE_URLS[config.provider] || (config.provider === 'g4f' ? (config.base_url || 'http://localhost:1337/v1') : null);
  if (!baseUrl){
    return { ok: false, message: null, error: `Tool-calling isn't supported for ${config.provider} yet — only OpenAI, DeepSeek, Groq, OpenRouter, and g4f (OpenAI-compatible APIs) support it currently.` };
  }
  try {
    const { url, options } = openAiCompatibleRequest(baseUrl, config, messages, tools);
    const r = await fetchWithTimeout(url, options);
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    if (!r.ok){
      const msg = (data && ((typeof data.error === 'string' ? data.error : data.error?.message) || data.message)) || `HTTP ${r.status}`;
      return { ok: false, message: null, error: msg, status: r.status };
    }
    const message = data && data.choices && data.choices[0] && data.choices[0].message;
    if (!message) return { ok: false, message: null, error: 'Empty response from provider.', status: r.status };
    return { ok: true, message, error: null, status: r.status };
  } catch (err) {
    return { ok: false, message: null, error: String(err && err.message ? err.message : err), status: 0 };
  }
}

function buildRequest(config, messages){
  const provider = config.provider;

  if (provider === 'TryFree'){
    return {
      url: `${(config.base_url || '').replace(/\/$/, '')}/chat`,
      options: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // Owner admin key, only when activated in Settings. The worker
          // hashes it and compares to its stored hash, then skips the cap.
          ...(config.admin_key ? { 'X-Argus-Admin-Key': config.admin_key } : {}),
        },
        body: JSON.stringify({
          deviceId: config.device_id || 'unknown',
          model: config.model,
          system: config.system_prompt || undefined,
          messages
        })
      }
    };
  }

  if (provider === 'OpenAI') return openAiCompatibleRequest('https://api.openai.com/v1', config, messages);
  if (provider === 'DeepSeek') return openAiCompatibleRequest('https://api.deepseek.com', config, messages);
  if (provider === 'Groq') return openAiCompatibleRequest('https://api.groq.com/openai/v1', config, messages);
  if (provider === 'OpenRouter') return openAiCompatibleRequest('https://openrouter.ai/api/v1', config, messages);
  if (provider === 'g4f') return openAiCompatibleRequest(config.base_url || 'http://localhost:1337/v1', config, messages);
  if (provider === 'Ollama') {
    const base = (config.base_url || 'http://localhost:11434').replace(/\/$/, '');
    return {
      url: `${base}/api/chat`,
      options: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: config.model,
          messages: [
            ...(config.system_prompt ? [{ role: 'system', content: config.system_prompt }] : []),
            ...messages
          ],
          stream: false,
          options: { temperature: config.temperature, top_p: config.top_p }
        })
      }
    };
  }
  if (provider === 'Anthropic') {
    return {
      url: 'https://api.anthropic.com/v1/messages',
      options: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': config.api_key || '',
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: config.model,
          max_tokens: config.max_tokens || 1024,
          temperature: config.temperature,
          top_p: config.top_p,
          system: config.system_prompt || undefined,
          messages
        })
      }
    };
  }
  if (provider === 'Google') {
    const key = config.api_key || '';
    const contents = messages.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${config.model}:generateContent?key=${encodeURIComponent(key)}`,
      options: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents,
          systemInstruction: config.system_prompt ? { parts: [{ text: config.system_prompt }] } : undefined,
          generationConfig: {
            temperature: config.temperature,
            topP: config.top_p,
            maxOutputTokens: config.max_tokens
          }
        })
      }
    };
  }

  throw new Error(`Unknown provider: ${provider}`);
}

function extractText(provider, data){
  if (provider === 'TryFree'){
    return data.text || '';
  }
  if (provider === 'Anthropic'){
    return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
  }
  if (provider === 'Google'){
    const cand = (data.candidates || [])[0];
    return cand ? (cand.content.parts || []).map(p => p.text).join('') : '';
  }
  if (provider === 'Ollama'){
    return data.message ? data.message.content : '';
  }
  // OpenAI-compatible (OpenAI, DeepSeek, Groq, OpenRouter, g4f)
  return data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : '';
}

/**
 * The one function the rest of the app calls. Never throws for expected failure
 * modes (bad key, network error, provider down) — always resolves with
 * { ok, text, error, raw } so callers can show a clean message instead of crashing.
 */
async function chatCompletion(config, messages){
  try {
    const { url, options } = buildRequest(config, messages);
    const r = await fetchWithTimeout(url, options);
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { data = null; }

    if (!r.ok){
      const msg = (data && ((typeof data.error === 'string' ? data.error : data.error?.message) || data.message)) || `HTTP ${r.status}`;
      // Surface the Try Free daily cap as a first-class result so the UI can
      // show the upgrade prompt instead of a raw provider error. The worker
      // is the real enforcer; this just translates its answer.
      const limitReached = config.provider === 'TryFree' &&
        (r.status === 429 || /limit|quota|free messages/i.test(msg));
      return { ok: false, text: '', error: msg, raw: data, status: r.status, limitReached };
    }
    const replyText = extractText(config.provider, data || {});
    if (!replyText) return { ok: false, text: '', error: 'Empty response from provider.', raw: data, status: r.status };
    return { ok: true, text: replyText, error: null, raw: data, status: r.status };
  } catch (err) {
    console.error('[Argus] fetch error in chatCompletion:', err);
    const causeText = err && err.cause ? ` (${String(err.cause.code || err.cause.message || err.cause)})` : '';
    return { ok: false, text: '', error: `${String(err && err.message ? err.message : err)}${causeText}`, raw: null, status: 0 };
  }
}

/**
 * Test Connection: sends a minimal message, times it, and reports back
 * a clean success/failure with latency — never throws.
 */
async function testConnection(config){
  const start = Date.now();
  // Try Free: ping the worker's model list instead of sending a chat
  // message, so testing the connection doesn't burn one of the 5 free
  // daily messages.
  if (config.provider === 'TryFree'){
    try {
      const r = await fetchWithTimeout(`${(config.base_url || '').replace(/\/$/, '')}/models`);
      const latencyMs = Date.now() - start;
      if (!r.ok) return { ok: false, latencyMs, provider: config.provider, model: config.model, message: `Free service unreachable (HTTP ${r.status}).` };
      return { ok: true, latencyMs, provider: config.provider, model: config.model, message: 'Connected successfully.' };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, provider: config.provider, model: config.model, message: String(err && err.message ? err.message : err) };
    }
  }
  const result = await chatCompletion(config, [{ role: 'user', content: 'Reply with just: OK' }]);
  const latencyMs = Date.now() - start;
  if (!result.ok){
    return { ok: false, latencyMs, provider: config.provider, model: config.model, message: result.error };
  }
  return { ok: true, latencyMs, provider: config.provider, model: config.model, message: 'Connected successfully.' };
}

module.exports = { MODEL_CATALOG, listModels, chatCompletion, testConnection, chatWithTools };
