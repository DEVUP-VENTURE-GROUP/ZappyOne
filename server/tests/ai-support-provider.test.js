// AI provider abstraction (ai/provider) against a MOCKED fetch: no real OpenRouter call is made.
// Proves model fallback, the json → plain retry, timeouts, refused keys stopping at once, and empty replies.
const config = require('../src/config');
const breaker = require('../src/core/resilience/breaker');
const { completeWithFallback, ProviderError } = require('../src/modules/ai/provider');

const realFetch = global.fetch;
const ok = (content, model = 'm') => ({ status: 200, ok: true, json: async () => ({ model, choices: [{ message: { content } }] }) });
const status = (code) => ({ status: code, ok: code < 400, json: async () => ({ error: { message: 'x' } }) });

let sentBodies;
beforeEach(() => {
  breaker.reset('openrouter');
  config.ai.apiKey = 'test-key-not-real';
  sentBodies = [];
});
afterAll(() => { global.fetch = realFetch; });

function fetchSequence(...answers) {
  global.fetch = jest.fn(async (url, init) => {
    sentBodies.push(JSON.parse(init.body));
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  });
}

test('returns the first model\'s text and asks for JSON when told to', async () => {
  fetchSequence(ok('{"type":"answer","message":"hi"}', 'model-a'));
  const out = await completeWithFallback({ models: ['model-a', 'model-b'], messages: [{ role: 'user', content: 'q' }], json: true });
  expect(out).toMatchObject({ text: '{"type":"answer","message":"hi"}', model: 'model-a', provider: 'openrouter' });
  expect(sentBodies[0].response_format).toEqual({ type: 'json_object' });
  expect(global.fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer test-key-not-real');
});

test('a rate-limited or failing model falls through to the next', async () => {
  fetchSequence(status(429), ok('answer from b', 'model-b'));
  const out = await completeWithFallback({ models: ['model-a', 'model-b'], messages: [] });
  expect(out.model).toBe('model-b');
  expect(sentBodies.map((b) => b.model)).toEqual(['model-a', 'model-b']);
});

test('a model that rejects json is asked again without it', async () => {
  fetchSequence(status(400), ok('plain'));
  const out = await completeWithFallback({ models: ['model-a'], messages: [], json: true });
  expect(out.text).toBe('plain');
  expect(sentBodies[0].response_format).toBeDefined();
  expect(sentBodies[1].response_format).toBeUndefined();
});

test.each([[401, 'an invalid key'], [402, 'no credit'], [403, 'a forbidden key']])('%s (%s) stops at once: same key for every model, and the breaker stays closed', async (code) => {
  fetchSequence(status(code), ok('never'));
  await expect(completeWithFallback({ models: ['a', 'b'], messages: [] })).rejects.toMatchObject({ code: 'UNAVAILABLE', retryable: false });
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(breaker.stateOf('openrouter').openUntil).toBe(0);
});

test('a timeout is reported as TIMEOUT after every model was tried', async () => {
  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  fetchSequence(timeout, timeout);
  await expect(completeWithFallback({ models: ['a', 'b'], messages: [] })).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true });
});

test('an empty reply is an error, not an answer', async () => {
  fetchSequence(ok('   '));
  await expect(completeWithFallback({ models: ['a'], messages: [] })).rejects.toMatchObject({ code: 'EMPTY' });
});

test('no key configured: UNAVAILABLE without any network call', async () => {
  config.ai.apiKey = '';
  global.fetch = jest.fn();
  await expect(completeWithFallback({ models: ['a'], messages: [] })).rejects.toBeInstanceOf(ProviderError);
  expect(global.fetch).not.toHaveBeenCalled();
});

test('a deadline already spent never calls the model', async () => {
  global.fetch = jest.fn();
  await expect(completeWithFallback({ models: ['a'], messages: [], deadline: Date.now() + 100 })).rejects.toMatchObject({ code: 'TIMEOUT' });
  expect(global.fetch).not.toHaveBeenCalled();
});

test('the admin chat helper keeps its contract: first answer, or null when every model fails', async () => {
  const chat = require('../src/modules/ai/chat.service');
  config.ai.textModels = ['a', 'b'];
  fetchSequence(status(503), ok('admin answer', 'b'));
  expect(await chat.chat([{ role: 'user', content: 'q' }])).toEqual({ text: 'admin answer', model: 'b' });
  breaker.reset('openrouter');
  fetchSequence(status(429), status(429));
  expect(await chat.chat([{ role: 'user', content: 'q' }])).toBeNull();
});

test('after repeated 5xx the circuit breaker opens: later calls fail fast as UNAVAILABLE, with no network call', async () => {
  const failures = Array.from({ length: 5 }, () => status(503));
  fetchSequence(...failures);
  for (let i = 0; i < 5; i += 1) {
    await expect(completeWithFallback({ models: ['a'], messages: [] })).rejects.toMatchObject({ code: 'UPSTREAM' });
  }
  global.fetch = jest.fn();
  await expect(completeWithFallback({ models: ['a', 'b'], messages: [] })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(global.fetch).not.toHaveBeenCalled();
});

test('a 429 or a rejected request never trips the breaker (only outages do)', async () => {
  fetchSequence(...Array.from({ length: 6 }, () => status(429)));
  for (let i = 0; i < 6; i += 1) await expect(completeWithFallback({ models: ['a'], messages: [] })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  expect(breaker.stateOf('openrouter').openUntil).toBe(0);
});

test('each model call gets at most the time left before the turn deadline', async () => {
  const spy = jest.spyOn(breaker, 'fetchVia');
  fetchSequence(status(429), ok('late answer'));
  await completeWithFallback({ models: ['a', 'b'], messages: [], timeoutMs: 15000, deadline: Date.now() + 5000 });
  const timeouts = spy.mock.calls.map((c) => c[3].timeoutMs);
  expect(timeouts).toHaveLength(2);
  for (const t of timeouts) expect(t).toBeLessThanOrEqual(5000);
  spy.mockRestore();
});

describe('usage accounting (onAttempt): one report per attempt, counts only', () => {
  const withUsage = (content, model, usage) => ({ status: 200, ok: true, json: async () => ({ model, choices: [{ message: { content } }], usage }) });

  test('each attempt reports its model, outcome and the tokens the provider sent; a fallback is its own attempt', async () => {
    fetchSequence(status(429), withUsage('answer', 'model-b-2026', { prompt_tokens: 812, completion_tokens: 40, total_tokens: 852, cost: 0.0004 }));
    const seen = [];
    const out = await completeWithFallback({ models: ['model-a', 'model-b'], messages: [], onAttempt: (a) => seen.push(a) });
    expect(out.usage).toEqual({ promptTokens: 812, completionTokens: 40, totalTokens: 852, providerCost: 0.0004 });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ provider: 'openrouter', model: 'model-a', outcome: 'RATE_LIMITED', status: 429, sent: true, usage: null });
    expect(seen[1]).toMatchObject({ model: 'model-b', responseModel: 'model-b-2026', outcome: 'ok', status: 200, usage: { promptTokens: 812, completionTokens: 40 } });
    expect(Number.isFinite(seen[1].latencyMs)).toBe(true);
    // Nothing that could carry a secret or content: no headers, no body, no text.
    expect(JSON.stringify(seen)).not.toMatch(/Bearer|test-key-not-real|answer|Authorization/);
  });

  test('missing or malformed usage is reported as null, never invented', async () => {
    fetchSequence(withUsage('a', 'm', undefined), withUsage('b', 'm', { prompt_tokens: 'many' }), withUsage('c', 'm', { prompt_tokens: -5, completion_tokens: 7 }));
    const seen = [];
    await completeWithFallback({ models: ['m'], messages: [], onAttempt: (a) => seen.push(a) });
    await completeWithFallback({ models: ['m'], messages: [], onAttempt: (a) => seen.push(a) });
    await completeWithFallback({ models: ['m'], messages: [], onAttempt: (a) => seen.push(a) });
    expect(seen.map((a) => a.usage)).toEqual([null, null, { promptTokens: null, completionTokens: 7, totalTokens: null }]);
  });

  test('timeouts, empty answers and a resting breaker are reported; resting means nothing was sent', async () => {
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    fetchSequence(timeout, withUsage('   ', 'm', { prompt_tokens: 100, completion_tokens: 0 }));
    const seen = [];
    await expect(completeWithFallback({ models: ['m1', 'm2'], messages: [], onAttempt: (a) => seen.push(a) })).rejects.toBeTruthy();
    expect(seen.map((a) => [a.outcome, a.sent])).toEqual([['TIMEOUT', true], ['EMPTY', true]]);
    expect(seen[1].usage).toEqual({ promptTokens: 100, completionTokens: 0, totalTokens: null });
    for (let i = 0; i < 5; i += 1) { fetchSequence(status(503)); await completeWithFallback({ models: ['m'], messages: [] }).catch(() => {}); }
    const resting = [];
    await expect(completeWithFallback({ models: ['m'], messages: [], onAttempt: (a) => resting.push(a) })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(resting).toEqual([expect.objectContaining({ outcome: 'RESTING', sent: false })]);
  });

  test('a throwing accounting callback never breaks the call, and callers without one behave exactly as before', async () => {
    fetchSequence(ok('fine'));
    await expect(completeWithFallback({ models: ['m'], messages: [], onAttempt: () => { throw new Error('boom'); } })).resolves.toMatchObject({ text: 'fine' });
    fetchSequence(ok('fine'));
    await expect(completeWithFallback({ models: ['m'], messages: [] })).resolves.toMatchObject({ text: 'fine', usage: null });
    expect(sentBodies.at(-1)).not.toHaveProperty('onAttempt');
  });
});
