// Text chat through the AI provider (ai/provider) for admin analysis: tries each configured model in order and returns the first real answer, or null.
const config = require('../../config');
const logger = require('../../core/logger');
const { completeWithFallback, getProvider } = require('./provider');

const enabled = () => getProvider().enabled();

async function chat(messages, { maxTokens = 4000, timeoutMs = 60000 } = {}) {
  if (!enabled()) return null;
  try {
    const out = await completeWithFallback({ models: config.ai.textModels, messages, maxTokens, timeoutMs, title: 'ZappyOne admin' });
    return { text: out.text, model: out.model };
  } catch (e) {
    logger.warn({ code: e.code, status: e.status }, '[ai] no model gave an answer');
    return null;
  }
}

module.exports = { chat, enabled };
