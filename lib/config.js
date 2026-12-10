'use strict';
/** Single home for limits and defaults, so they are easy to find and change. */
const LIMITS = {
  topic: 200,
  question: 300,
  explanation: 2000,
  minExplanation: 20,
  interactionId: 60000,
  historyMessages: 10,
  historyChars: 4000,
};

const TIMEOUTS_MS = { gemini: 25000, groq: 20000, openai: 20000 };

const TOKENS = { lesson: 4000, answer: 1500, grade: 1500 };

const DEFAULT_GEMINI_MODEL = 'gemini-3.1-flash-lite';
const FALLBACK_GEMINI_MODEL = 'gemini-3.6-flash';
const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const MAX_AI_ATTEMPTS = 2; // first try + one repair retry when the JSON is invalid

const DEFAULT_ORIGINS = [
  'https://slate-mind.vercel.app',
  'https://slatmind.vercel.app',
  'http://localhost:3000',
];

/** Exact-match CORS allow-list. Add more with ALLOWED_ORIGINS=https://a.com,https://b.com */
function allowedOrigins(env = process.env) {
  const extra = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return new Set([...DEFAULT_ORIGINS, ...extra]);
}

module.exports = {
  LIMITS, TIMEOUTS_MS, TOKENS, MAX_AI_ATTEMPTS,
  DEFAULT_GEMINI_MODEL, FALLBACK_GEMINI_MODEL,
  DEFAULT_GROQ_MODEL, DEFAULT_OPENAI_MODEL,
  allowedOrigins,
};
