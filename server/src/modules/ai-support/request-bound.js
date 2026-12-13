/**
 * A conservative upper bound on the tokens ONE provider request can be billed for, computed from the
 * request actually being sent (ai-support/budget.js attemptGate holds this before the request leaves).
 *
 *   input   every message's content (system instructions with the knowledge passages and the tool list,
 *           the history, the person's message, earlier replies and tool results of this turn) counted
 *           as UTF-8 BYTES, plus a fixed allowance per message and per request for the chat template
 *           (role markers, separators) and for JSON mode.
 *   output  the max_tokens the request is sent with, clamped by the budget (budget.js EXTEND).
 *
 * Why bytes: the text tokenizers the configured models use (byte-level BPE, and SentencePiece with byte
 * fallback) never produce more tokens than the text has bytes: every token covers at least one byte. So
 * bytes are an upper bound without knowing the model's tokenizer; the real count is usually 3-4 times
 * lower, which makes the hold generous, never short. Tools are described inside the system message
 * (prompt.js), not sent as provider tool schemas, so they are counted here too.
 *
 * What this cannot see, and why a provider-side spending limit is still required (runbook):
 *   - anything a provider adds that is not in the request (a hidden system prompt of its own);
 *   - reasoning tokens a model spends beyond max_tokens, if a routed provider does not count them in it;
 *   - a provider that ignores max_tokens.
 * Settlement never charges more than the hold (usage.js); anything a provider bills beyond it is
 * recorded as an overrun, alerted, and counted against the limit from then on.
 */

// Chat-template allowance per message (role markers, separators: 3-6 tokens in the common templates) and
// per request (reply priming, JSON-mode instructions a router may add). Deliberately generous.
const PER_MESSAGE = 16;
const PER_REQUEST = 64;
const JSON_MODE = 64;

const bytes = (s) => Buffer.byteLength(typeof s === 'string' ? s : JSON.stringify(s ?? ''), 'utf8');

/** Upper bound on the input tokens of these chat messages. */
function inputBound(messages = [], { json = false } = {}) {
  let n = PER_REQUEST + (json ? JSON_MODE : 0);
  for (const m of messages) n += PER_MESSAGE + bytes(m.role) + bytes(m.content);
  return n;
}

/**
 * Per-model token limits an operator configured (AI_SUPPORT_MODEL_LIMITS), e.g.
 *   {"openai/gpt-4o-mini":{"contextTokens":128000,"maxOutputTokens":4000}}
 * Nothing here knows a model's limits on its own: an unconfigured model has none beyond
 * AI_SUPPORT_MAX_TOKENS. Returns { limits: Map, error }.
 */
let cache = { raw: null, parsed: null };
function modelLimits(raw = '') {
  if (cache.raw === raw && cache.parsed) return cache.parsed;
  const limits = new Map();
  let error = null;
  if (String(raw).trim()) {
    try {
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not an object');
      for (const [model, l] of Object.entries(obj)) {
        const ok = (v) => v === undefined || (Number.isInteger(v) && v > 0);
        if (!l || !ok(l.contextTokens) || !ok(l.maxOutputTokens)) { error = `limits for ${model.slice(0, 80)} need positive whole numbers`; limits.clear(); break; }
        limits.set(model, { contextTokens: l.contextTokens || null, maxOutputTokens: l.maxOutputTokens || null });
      }
    } catch {
      error = error || 'AI_SUPPORT_MODEL_LIMITS is not valid JSON';
      limits.clear();
    }
  }
  cache = { raw, parsed: { limits, error } };
  return cache.parsed;
}

module.exports = { inputBound, modelLimits, bytes, PER_MESSAGE, PER_REQUEST, JSON_MODE };
