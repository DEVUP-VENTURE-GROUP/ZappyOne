/**
 * Text models behind one call, so features ask for "a completion" and never
 * talk to a vendor directly.
 *
 * OpenRouter is the only provider today (it fronts many model vendors behind
 * one OpenAI-compatible API). Adding another provider is a new entry in
 * PROVIDERS with the same `complete()` contract; callers do not change.
 *
 * Every failure is a ProviderError with a stable `code`, so callers can decide
 * whether to try the next model (TIMEOUT, RATE_LIMITED, UPSTREAM, EMPTY,
 * REJECTED) or stop (UNAVAILABLE: the key is missing, refused or out of credit).
 * Nothing here logs message content.
 */
const config = require('../../config');
const breaker = require('../../core/resilience/breaker');

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
// Circuit breaker names (core/resilience/breaker). Admin AI keeps the shared 'openrouter' breaker,
// which ZappyLens also uses; a feature that passes its own `breakerKey` rests on its own failures
// only, so its outage cannot pause the others and theirs cannot pause it.
const BREAKER = 'openrouter';

class ProviderError extends Error {
  constructor(code, message, { status = null, retryable = false } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

const openrouter = {
  name: 'openrouter',
  enabled: () => Boolean(config.ai?.apiKey),

  /**
   * One completion from one model. `json` asks for a JSON object (OpenAI
   * `response_format: json_object`); callers still parse defensively because
   * not every routed provider honours it.
   */
  async complete({ model, messages, maxTokens = 800, temperature = 0.2, json = false, timeoutMs = 15000, title = 'ZappyOne', breakerKey = BREAKER, onAttempt = null }) {
    if (!openrouter.enabled()) throw new ProviderError('UNAVAILABLE', 'AI is not configured');
    const started = Date.now();
    // Usage accounting (optional): one report per attempt, sent to the provider or not. Never content, never headers.
    const report = (outcome, extra = {}) => {
      if (typeof onAttempt !== 'function') return;
      try {
        onAttempt({ provider: 'openrouter', model, responseModel: null, outcome, status: null, sent: true, usage: null, latencyMs: Date.now() - started, ...extra });
      } catch { /* accounting must never break the call */ }
    };
    const fail = (err, extra) => { report(err.code, { status: err.status, ...extra }); return err; };
    const body = {
      model,
      max_tokens: maxTokens,
      temperature,
      // Reasoning models otherwise spend the whole budget thinking and return no text.
      reasoning: { effort: 'low', exclude: true },
      messages,
    };
    if (json) body.response_format = { type: 'json_object' };

    let res;
    try {
      res = await breaker.fetchVia(breakerKey, OPENROUTER_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.ai.apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': config.lens?.publicUrl || 'https://www.zappyone.com',
          'X-Title': title,
        },
        body: JSON.stringify(body),
      }, { timeoutMs });
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw fail(new ProviderError('TIMEOUT', 'The model took too long', { retryable: true }));
      // Resting: the breaker refused before anything was sent, so nothing can have been billed.
      if (e?.code === 'SERVICE_RESTING') throw fail(new ProviderError('UNAVAILABLE', 'AI is resting after repeated failures', { status: 503 }), { outcome: 'RESTING', sent: false });
      throw fail(new ProviderError('UPSTREAM', 'The model service failed', { status: e?.upstream || e?.status || null, retryable: true }));
    }

    const data = await res.json().catch(() => null);
    const usage = usageOf(data);
    const responseModel = typeof data?.model === 'string' ? data.model : null;
    if (res.status === 429) throw fail(new ProviderError('RATE_LIMITED', 'The model is rate limited', { status: 429, retryable: true }));
    if ([401, 402, 403].includes(res.status)) throw fail(new ProviderError('UNAVAILABLE', 'The AI key was refused or has no credit', { status: res.status }));
    if (!res.ok) throw fail(new ProviderError('REJECTED', 'The model refused the request', { status: res.status }));
    const text = data?.choices?.[0]?.message?.content;
    // An empty answer may still have been billed: its usage, when reported, is kept.
    if (typeof text !== 'string' || !text.trim()) throw fail(new ProviderError('EMPTY', 'The model returned no text', { retryable: true }), { usage, responseModel, status: res.status });
    report('ok', { usage, responseModel, status: res.status });
    return {
      text: text.trim(),
      model: responseModel || model,
      provider: 'openrouter',
      usage,
    };
  },
};

/**
 * Token counts from an OpenAI-compatible `usage` block, or null when the provider sent none.
 * Each count is kept only as reported: a missing one stays null, never 0 (ai-support/usage.js
 * decides how a missing count is charged). `cost` is kept only if the provider itself reports it
 * (OpenRouter reports it in USD credits); it is never computed here.
 */
function usageOf(data) {
  const u = data?.usage;
  if (!u || typeof u !== 'object') return null;
  const n = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  const out = { promptTokens: n(u.prompt_tokens), completionTokens: n(u.completion_tokens), totalTokens: n(u.total_tokens) };
  if (out.promptTokens === null && out.completionTokens === null && out.totalTokens === null) return null;
  if (Number.isFinite(u.cost) && u.cost >= 0) out.providerCost = u.cost;
  return out;
}

const PROVIDERS = { openrouter };

function getProvider(name = 'openrouter') {
  const p = PROVIDERS[name];
  if (!p) throw new ProviderError('UNAVAILABLE', `Unknown AI provider ${name}`);
  return p;
}

/** One attempt's timeout within the overall deadline; throws (the last error, or TIMEOUT) when too little is left. */
function attemptTimeout(deadline, timeoutMs, last) {
  const wanted = timeoutMs || 15000;
  if (!deadline) return wanted;
  const left = deadline - Date.now();
  if (left < 1500) throw last || new ProviderError('TIMEOUT', 'No time left for the model', { retryable: true });
  return Math.min(wanted, left);
}

/** The request as the gate allowed it: its max_tokens and messages, and what it held reported with the attempt. */
function granted(opts, grant) {
  if (!grant) return {};
  const out = {};
  if (Number.isInteger(grant.maxTokens) && grant.maxTokens > 0) out.maxTokens = grant.maxTokens;
  if (Array.isArray(grant.messages)) out.messages = grant.messages;
  if (grant.reserved && typeof opts.onAttempt === 'function') out.onAttempt = (a) => opts.onAttempt({ ...a, reserved: grant.reserved });
  return out;
}

/**
 * Try each model in order and return the first answer. A model that rejects
 * `json` (400) is asked once more without it. UNAVAILABLE stops at once: the
 * same key serves every model. `deadline` (epoch ms) caps the whole attempt.
 *
 * `beforeAttempt` (optional, async): awaited before EVERY outbound request,
 * the fallbacks and the retry without json included, with the request about to
 * be sent ({ model, json, messages, maxTokens }). If it throws, nothing is sent
 * and its error ends the call unchanged. It may return { maxTokens, messages,
 * reserved }: the request is then sent with THAT max_tokens and those messages
 * (a spending limit clamps the output and may drop history so the request fits
 * what it holds; ai-support/budget.js attemptGate), and `reserved` is reported
 * with the attempt so its charge can be capped at what was held. Callers
 * without it behave as before.
 */
async function completeWithFallback({ provider = 'openrouter', models, deadline = null, beforeAttempt = null, ...opts }) {
  const p = getProvider(provider);
  if (!p.enabled()) throw new ProviderError('UNAVAILABLE', 'AI is not configured');
  let last = null;
  for (const model of models) {
    for (const json of opts.json ? [true, false] : [false]) {
      const timeoutMs = attemptTimeout(deadline, opts.timeoutMs, last);
      const grant = beforeAttempt ? await beforeAttempt({ model, json, messages: opts.messages, maxTokens: opts.maxTokens }) : null;
      try {
        return await p.complete({ ...opts, ...granted(opts, grant), model, json, timeoutMs });
      } catch (e) {
        last = e instanceof ProviderError ? e : new ProviderError('UPSTREAM', 'The model call failed', { retryable: true });
        if (last.code === 'UNAVAILABLE') throw last;
        if (last.code === 'REJECTED' && json) continue; // try the same model without json
        break; // next model
      }
    }
  }
  throw last || new ProviderError('UNAVAILABLE', 'No model configured');
}

module.exports = { ProviderError, getProvider, completeWithFallback, usageOf, PROVIDERS, BREAKER };
