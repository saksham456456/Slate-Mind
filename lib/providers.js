'use strict';
const {
  TIMEOUTS_MS,
  DEFAULT_GEMINI_MODEL,
  FALLBACK_GEMINI_MODEL,
  DEFAULT_GROQ_MODEL,
  DEFAULT_OPENAI_MODEL,
} = require('./config');
const { httpError } = require('./http');

/** Ignores empty keys and the placeholders shipped in .env.example (e.g. your_gemini_key_here). */
const realKey = key => Boolean(key) && !/your[_-]/i.test(key);

/** Gemini endpoint builder: supports GEMINI_API_URL override (e.g. mock server in tests). */
function buildGeminiUrl(model, env = process.env) {
  if (env.GEMINI_API_URL) return env.GEMINI_API_URL;
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

/** Formats chat messages from OpenAI style to Gemini's native API format. */
function formatGeminiPayload(messages, maxTokens) {
  let systemInstruction;
  const sysParts = [];
  const rawContents = [];

  for (const m of (messages || [])) {
    if (!m) continue;
    if (m.role === 'system') {
      if (m.content) sysParts.push(m.content);
    } else {
      rawContents.push({
        role: m.role === 'assistant' ? 'model' : 'user',
        text: m.content || '',
      });
    }
  }

  if (sysParts.length) {
    systemInstruction = {
      parts: [{ text: sysParts.join('\n\n') }],
    };
  }

  // Gemini requires alternating roles (user <-> model) and starting with user
  const contents = [];
  for (const item of rawContents) {
    if (contents.length === 0 && item.role === 'model') continue;
    if (contents.length > 0 && contents[contents.length - 1].role === item.role) {
      contents[contents.length - 1].parts[0].text += `\n\n${item.text}`;
    } else {
      contents.push({
        role: item.role,
        parts: [{ text: item.text }],
      });
    }
  }

  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: 'Hello' }] });
  }

  const payload = {
    contents,
    generationConfig: {
      temperature: 0.5,
      maxOutputTokens: maxTokens,
      responseMimeType: 'application/json',
    },
  };

  if (systemInstruction) {
    payload.systemInstruction = systemInstruction;
  }

  return payload;
}

/** Providers that have a key, in priority order. Read at call time so tests can swap env. */
function providers(env = process.env) {
  const list = [];
  if (realKey(env.GEMINI_API_KEY)) {
    const model = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
    list.push({
      name: 'gemini',
      kind: 'gemini',
      key: env.GEMINI_API_KEY,
      timeoutMs: TIMEOUTS_MS.gemini || 25000,
      customUrl: Boolean(env.GEMINI_API_URL),
      url: (m) => buildGeminiUrl(m || model, env),
      model,
    });
  }
  if (realKey(env.GROQ_API_KEY)) {
    list.push({
      name: 'groq',
      kind: 'openai',
      key: env.GROQ_API_KEY,
      timeoutMs: TIMEOUTS_MS.groq || 20000,
      url: () => env.GROQ_API_URL || 'https://api.groq.com/openai/v1/chat/completions',
      model: env.GROQ_MODEL || DEFAULT_GROQ_MODEL,
    });
  }
  if (realKey(env.OPENAI_API_KEY)) {
    list.push({
      name: 'openai',
      kind: 'openai',
      key: env.OPENAI_API_KEY,
      timeoutMs: TIMEOUTS_MS.openai || 20000,
      url: () => env.OPENAI_API_URL || 'https://api.openai.com/v1/chat/completions',
      model: env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
    });
  }
  return list;
}

const hasLiveAI = (env = process.env) => providers(env).length > 0;

function makeProviderError(providerName, status, errText) {
  return Object.assign(new Error(`${providerName} ${status}: ${errText}`), { status });
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini(p, messages, maxTokens) {
  const payload = formatGeminiPayload(messages, maxTokens);
  const headers = {
    'Content-Type': 'application/json',
    'x-goog-api-key': p.key,
  };
  const body = JSON.stringify(payload);
  const models = p.customUrl
    ? [p.model]
    : [...new Set([p.model, FALLBACK_GEMINI_MODEL, 'gemini-flash-latest'])];
  const perAttemptMs = p.customUrl ? p.timeoutMs : Math.min(p.timeoutMs, 14000);

  let lastErr;
  for (const activeModel of models) {
    try {
      const r = await fetchWithTimeout(p.url(activeModel), { method: 'POST', headers, body }, perAttemptMs);
      if (!r.ok) {
        const errText = (await r.text()).slice(0, 200);
        const err = makeProviderError(p.name, r.status, errText);
        if ((r.status === 404 || r.status === 429 || r.status === 503) && !p.customUrl) {
          lastErr = err;
          continue;
        }
        throw err;
      }

      const data = await r.json();
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text
        || data.choices?.[0]?.message?.content;

      if (!text || !text.trim()) {
        const reason = data.candidates?.[0]?.finishReason || 'empty';
        throw new Error(`${p.name}: empty reply (${reason})`);
      }
      return text;
    } catch (err) {
      lastErr = err;
      if (err.name === 'AbortError' && !p.customUrl) continue;
      if (err.status && err.status !== 404 && err.status !== 429 && err.status !== 503) throw err;
      if (p.customUrl) throw err;
    }
  }
  throw lastErr;
}

async function callOpenAICompat(p, messages, maxTokens, signal) {
  const r = await fetch(p.url(p.model), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${p.key}`,
    },
    body: JSON.stringify({
      model: p.model,
      messages,
      temperature: 0.5,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
    }),
    signal,
  });

  if (!r.ok) {
    const errText = (await r.text()).slice(0, 200);
    throw makeProviderError(p.name, r.status, errText);
  }

  const data = await r.json();
  const text = data.choices?.[0]?.message?.content;
  if (!text || !text.trim()) {
    const reason = data.choices?.[0]?.finish_reason || 'empty';
    throw new Error(`${p.name}: empty reply (${reason})`);
  }
  return text;
}

async function callProvider(p, messages, maxTokens) {
  if (p.kind === 'gemini') {
    return callGemini(p, messages, maxTokens);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), p.timeoutMs);
  try {
    return await callOpenAICompat(p, messages, maxTokens, ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

function classifyFailure(statuses, hasTimeout) {
  if (hasTimeout && statuses.length === 0) return 'AI_TIMEOUT';
  if (statuses.length && statuses.every(s => s === 401 || s === 403)) return 'AI_AUTH_FAILED';
  if (statuses.includes(429)) return 'AI_RATE_LIMITED';
  return 'AI_UNAVAILABLE';
}

/** Tries each configured provider in order and returns the first reply text. */
async function aiChat(messages, maxTokens) {
  const list = providers();
  if (!list.length) {
    throw httpError(503, 'No live AI is connected (set GEMINI_API_KEY, GROQ_API_KEY, or OPENAI_API_KEY).', {
      offline: true,
      code: 'AI_OFFLINE',
    });
  }
  const failures = [];
  const statuses = [];
  let hasTimeout = false;

  for (const p of list) {
    try {
      return await callProvider(p, messages, maxTokens);
    } catch (err) {
      if (err.name === 'AbortError') {
        hasTimeout = true;
        failures.push(`${p.name}: timed out`);
      } else {
        if (err.status) statuses.push(err.status);
        failures.push(err.message);
      }
      console.warn(`AI provider failed -> ${failures[failures.length - 1]}`);
    }
  }

  const code = classifyFailure(statuses, hasTimeout);
  const message = code === 'AI_AUTH_FAILED'
    ? 'AI authentication failed. Check the configured API key.'
    : code === 'AI_RATE_LIMITED'
      ? 'The AI service is rate-limited right now. Please try again in a moment.'
      : 'The AI service is busy right now. Please try again in a moment.';

  throw httpError(503, message, { detail: failures, code });
}

module.exports = { providers, hasLiveAI, aiChat };
