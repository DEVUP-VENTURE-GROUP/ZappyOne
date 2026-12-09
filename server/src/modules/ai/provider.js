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
  async complete({ model, messages, maxTokens = 800, temperature = 0.2, json = false, timeoutMs = 15000, title = 'ZappyOne', breakerKey = BREAKER }) {
    if (!openrouter.enabled()) throw new ProviderError('UNAVAILABLE', 'AI is not configured');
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
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new ProviderError('TIMEOUT', 'The model took too long', { retryable: true });
      if (e?.code === 'SERVICE_RESTING') throw new ProviderError('UNAVAILABLE', 'AI is resting after repeated failures', { status: 503 });
      throw new ProviderError('UPSTREAM', 'The model service failed', { status: e?.upstream || e?.status || null, retryable: true });
    }

    const data = await res.json().catch(() => null);
    if (res.status === 429) throw new ProviderError('RATE_LIMITED', 'The model is rate limited', { status: 429, retryable: true });
    if ([401, 402, 403].includes(res.status)) throw new ProviderError('UNAVAILABLE', 'The AI key was refused or has no credit', { status: res.status });
    if (!res.ok) throw new ProviderError('REJECTED', 'The model refused the request', { status: res.status });
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new ProviderError('EMPTY', 'The model returned no text', { retryable: true });
    return {
      text: text.trim(),
      model: data?.model || model,
      provider: 'openrouter',
      usage: data?.usage ? { promptTokens: data.usage.prompt_tokens ?? null, completionTokens: data.usage.completion_tokens ?? null } : null,
    };
  },
};

const PROVIDERS = { openrouter };

function getProvider(name = 'openrouter') {
  const p = PROVIDERS[name];
  if (!p) throw new ProviderError('UNAVAILABLE', `Unknown AI provider ${name}`);
  return p;
}

/**
 * Try each model in order and return the first answer. A model that rejects
 * `json` (400) is asked once more without it. UNAVAILABLE stops at once: the
 * same key serves every model. `deadline` (epoch ms) caps the whole attempt.
 */
async function completeWithFallback({ provider = 'openrouter', models, deadline = null, ...opts }) {
  const p = getProvider(provider);
  if (!p.enabled()) throw new ProviderError('UNAVAILABLE', 'AI is not configured');
  let last = null;
  for (const model of models) {
    for (const json of opts.json ? [true, false] : [false]) {
      const left = deadline ? deadline - Date.now() : null;
      if (left !== null && left < 1500) throw last || new ProviderError('TIMEOUT', 'No time left for the model', { retryable: true });
      const timeoutMs = left !== null ? Math.min(opts.timeoutMs || 15000, left) : (opts.timeoutMs || 15000);
      try {
        return await p.complete({ ...opts, model, json, timeoutMs });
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

module.exports = { ProviderError, getProvider, completeWithFallback, PROVIDERS, BREAKER };
