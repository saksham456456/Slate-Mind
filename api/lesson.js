'use strict';
const { generateLesson } = require('../lib/groq');
const { LIMITS } = require('../lib/config');
const { readBody, cleanText, encodeHistory, withApiHandler } = require('../lib/http');

module.exports = withApiHandler('[/api/lesson]', async (req, res) => {
  const body = readBody(req);
  const topic = cleanText(body.topic, LIMITS.topic, 'Topic');
  const { parsed, history } = await generateLesson(topic, {
    teachStyle: body.teachStyle, level: body.level, language: body.language,
  });
  res.json({ ...parsed, interactionId: encodeHistory(history) });
});
