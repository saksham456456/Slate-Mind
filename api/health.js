'use strict';
const { hasLiveAI, providers } = require('../lib/providers');
const { withApiHandler } = require('../lib/http');

module.exports = withApiHandler('[/api/health]', async (_req, res) => {
  const active = providers();
  const names = new Set(active.map(p => p.name));
  res.json({
    status: 'ok',
    hasKey: hasLiveAI(),
    providers: {
      gemini: names.has('gemini'),
      groq: names.has('groq'),
      openai: names.has('openai'),
    },
    priority: active.map(p => p.name),
    timestamp: new Date().toISOString(),
  });
}, { method: 'GET' });
