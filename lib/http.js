'use strict';
const { LIMITS, allowedOrigins } = require('./config');

/** Error whose message is safe to show to the user. */
function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, expose: true }, extra);
}

function requireMethod(req, method) {
  if (req.method !== method) throw httpError(405, 'Method not allowed', { code: 'METHOD_NOT_ALLOWED' });
}

function requirePost(req) {
  requireMethod(req, 'POST');
}

/** Enforces the exact-match CORS allow-list for serverless handlers as well as Express. */
function applyCors(req, res) {
  const origin = req.headers && req.headers.origin;
  if (origin) {
    res.setHeader('Vary', 'Origin');
    if (allowedOrigins().has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return true;
  }
  return false;
}

function readBody(req) {
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { throw httpError(400, 'Invalid JSON', { code: 'INVALID_JSON' }); }
  }
  return body && typeof body === 'object' ? body : {};
}

/** Required trimmed string with a max length. */
function cleanText(value, max, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw httpError(400, `${label} is required`, { code: 'INVALID_INPUT' });
  if (text.length > max) throw httpError(400, `${label} is too long`, { code: 'INVALID_INPUT' });
  return text;
}

const encodeHistory = history => Buffer.from(JSON.stringify(history)).toString('base64');

/** Returns an array, or null when the id is missing, too large or unreadable. */
function decodeHistory(id) {
  if (typeof id !== 'string' || !id.trim() || id.length > LIMITS.interactionId) return null;
  try {
    const history = JSON.parse(Buffer.from(id, 'base64').toString('utf8'));
    return Array.isArray(history) && history.length ? history : null;
  } catch { return null; }
}

/**
 * One place that turns any error into a JSON response.
 * Only messages we wrote ourselves (expose: true) reach the user: raw provider
 * errors can contain upstream response bodies and must stay in the server log.
 */
function sendError(res, label, err) {
  const status = err.status || (err.name === 'AbortError' ? 504 : 500);
  if (status >= 500) console.error(label, err.message, err.detail || '');
  const message = err.expose ? err.message
    : status === 504 ? 'The AI took too long to answer. Please try again.'
    : 'Something went wrong on our side. Please try again.';
  const code = err.code || (status === 504 ? 'AI_TIMEOUT' : status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST');
  res.status(status).json({
    error: message,
    code,
    ...(err.offline ? { offline: true } : {}),
  });
}

/** Shared wrapper for API endpoints: handles CORS preflight, HTTP method, and error mapping. */
function withApiHandler(label, handler, { method = 'POST' } = {}) {
  return async (req, res) => {
    try {
      if (applyCors(req, res)) return;
      if (method) requireMethod(req, method);
      await handler(req, res);
    } catch (err) {
      sendError(res, label, err);
    }
  };
}

module.exports = {
  httpError,
  requireMethod,
  requirePost,
  applyCors,
  readBody,
  cleanText,
  encodeHistory,
  decodeHistory,
  sendError,
  withApiHandler,
};
