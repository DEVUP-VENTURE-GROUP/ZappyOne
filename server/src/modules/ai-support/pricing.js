/**
 * What a model call is estimated to cost, from prices an operator configured
 * (AI_SUPPORT_PRICING). Nothing here knows a price on its own: a model with no
 * configured price has no cost estimate (null), and its tokens are still counted.
 *
 *   AI_SUPPORT_PRICING='{"openai/gpt-4o-mini":{"input":0.15,"output":0.6}}'
 *   prices per 1 million tokens, in AI_SUPPORT_PRICING_CURRENCY (default USD)
 *
 * Limits of the estimate (docs/ai-support-assistant.md):
 *   - it is only as right as the configured prices; copy them from the provider's
 *     price list and update them when the provider changes them;
 *   - it is keyed by the model slug ZappyOne asked for; a router that serves a
 *     different underlying model may bill another price;
 *   - discounts, cached-token pricing and per-request fees are not modelled.
 *     When the provider reports its own cost (OpenRouter `usage.cost`), that is
 *     stored next to the estimate so the two can be reconciled.
 *
 * Money is kept in nano-units (1e-9 of the currency) as whole numbers, so the
 * Redis budget can add it up exactly: a price per million tokens P is P * 1000
 * nano-units per token.
 */
const config = require('../../config');

const NANO = 1e9;
let cache = { raw: null, parsed: null };

/** { prices: Map<model, {input, output}>, error: string|null } for the configured JSON. */
function load() {
  const raw = config.aiSupport?.pricing || '';
  if (cache.raw === raw && cache.parsed) return cache.parsed;
  const prices = new Map();
  let error = null;
  if (raw.trim()) {
    try {
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not an object');
      for (const [model, p] of Object.entries(obj)) {
        const ok = p && Number.isFinite(p.input) && Number.isFinite(p.output) && p.input >= 0 && p.output >= 0;
        if (!ok) { error = `price for ${model.slice(0, 80)} needs numeric input and output`; prices.clear(); break; }
        prices.set(model, { input: p.input, output: p.output });
      }
    } catch (e) {
      error = error || 'AI_SUPPORT_PRICING is not valid JSON';
      prices.clear();
    }
  }
  cache = { raw, parsed: { prices, error } };
  return cache.parsed;
}

const priceOf = (model) => load().prices.get(model) || null;

/** Nano-units for these tokens on this model, rounded up; null when the model has no configured price. */
function costNano(model, promptTokens, completionTokens) {
  const p = priceOf(model);
  if (!p) return null;
  return Math.ceil((promptTokens || 0) * p.input * 1000 + (completionTokens || 0) * p.output * 1000);
}

/** The dearest per-token price over these models, in nano-units, for holding money before a call; null if any is unpriced. */
function maxTokenNano(models) {
  let max = 0;
  for (const m of models) {
    const p = priceOf(m);
    if (!p) return null;
    max = Math.max(max, p.input * 1000, p.output * 1000);
  }
  return Math.ceil(max);
}

/** Whether a money limit can be enforced for these models: the prices parse and every model has one. */
function check(models) {
  const { error } = load();
  if (error) return { ok: false, reason: error };
  const missing = models.filter((m) => !priceOf(m));
  if (missing.length) return { ok: false, reason: `no price configured for ${missing.length} model(s)`, missing };
  return { ok: true, reason: null };
}

const toMoney = (nano) => (nano === null || nano === undefined ? null : Number(nano) / NANO);
const currency = () => config.aiSupport?.pricingCurrency || 'USD';

module.exports = { load, priceOf, costNano, maxTokenNano, check, toMoney, currency, NANO };
