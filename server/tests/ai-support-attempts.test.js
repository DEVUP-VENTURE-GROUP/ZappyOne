// Every outbound provider request holds its own platform-budget reservation, and the person's turn
// is given back when nothing reached the provider. Through the real app, the real orchestrator and the
// REAL provider fallback loop (ai/provider completeWithFallback), with global fetch MOCKED: no request
// leaves this process and no real key is used. Redis is the in-process double (same Lua scripts).
jest.mock('../src/modules/ai-support/knowledge', () => ({ retrieve: async () => [] }));

const request = require('supertest');
const { startMongo, stopMongo } = require('./helpers');
const config = require('../src/config');
const breaker = require('../src/core/resilience/breaker');
const { BREAKER_KEY } = require('../src/modules/ai-support/orchestrator');

jest.setTimeout(120000);
const realFetch = global.fetch;
const saved = { ...config.aiSupport, budget: { ...config.aiSupport.budget } };
const savedKey = config.ai.apiKey;
let app; let User; let Usage; let budget; let limiter;
let n = 0;
let calls = [];

beforeAll(async () => {
  await startMongo();
  app = require('../src/app')();
  User = require('../src/modules/user/user.model');
  Usage = require('../src/modules/ai-support/usage.model');
  budget = require('../src/modules/ai-support/budget');
  limiter = require('../src/modules/ai-support/limiter');
});
afterAll(async () => {
  global.fetch = realFetch;
  Object.assign(config.aiSupport, saved);
  config.ai.apiKey = savedKey;
  breaker.reset(BREAKER_KEY);
  await stopMongo();
});
beforeEach(async () => {
  calls = [];
  breaker.reset(BREAKER_KEY);
  config.ai.apiKey = 'test-key-not-real';
  Object.assign(config.aiSupport, {
    ...saved, enabled: true, models: ['m/one', 'm/two', 'm/three'], turnBudgetMs: 18000, maxAttemptsPerTurn: 0, pricing: '',
    budget: { dailyTokens: 1_000_000, dailyCost: 0, warnPct: 80, callTokens: 3000 },
  });
  config.env = 'test';
  limiter.deps.isReady = () => true;
  require('../src/modules/ai-support/alerts').reset();
  await require('../src/config/redis').redis.flushall();
  await Usage.deleteMany({});
  await require('../src/modules/admin/ops-alerts').OpsAlert.deleteMany({});
});

const answer = (message) => ({ status: 200, ok: true, json: async () => ({ model: 'm', choices: [{ message: { content: JSON.stringify({ type: 'answer', message }) } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }) });
const tool = (name, args = {}) => ({ status: 200, ok: true, json: async () => ({ model: 'm', choices: [{ message: { content: JSON.stringify({ type: 'tool', tool: name, args }) } }], usage: { prompt_tokens: 90, completion_tokens: 10 } }) });
const fail = (code) => ({ status: code, ok: false, json: async () => ({ error: { message: 'x' } }) });

/** The provider's HTTP endpoint answers these in order; anything more fails the test. Nothing leaves the process. */
function upstream(...answers) {
  global.fetch = jest.fn(async (url, init) => {
    expect(String(url)).toMatch(/^https:\/\/openrouter\.ai\//);
    calls.push(JSON.parse(init.body).model);
    const next = answers.shift();
    if (!next) throw new Error('more provider requests than the test allowed');
    return next;
  });
}

const { signAccessToken } = require('../src/modules/auth/token.service');
async function person() {
  n += 1;
  const u = await User.create({ name: `Attempt ${n}`, phone: `74${String(n).padStart(8, '0')}` });
  const headers = { Authorization: `Bearer ${signAccessToken({ sub: String(u._id), role: 'user' })}`, 'X-Forwarded-For': `10.7.${Math.floor(n / 250)}.${n % 250}` };
  const c = await request(app).post('/api/ai-support/conversations').set(headers).send({});
  return { headers, id: c.body.conversation._id, ctx: { role: 'user', sub: String(u._id) } };
}
const say = (p, text, cmid) => request(app).post(`/api/ai-support/conversations/${p.id}/messages`).set(p.headers).send({ text, clientMessageId: cmid });
const today = () => budget.status(budget.utcDay(Date.now()));
const dayCount = async (p, cmid) => Number(await require('../src/config/redis').redis.get(limiter.keysFor(p.ctx, { conversationId: p.id, clientMessageId: cmid, now: Date.now() }).day) || 0);

describe('one reservation per outbound request', () => {
  test('a fallback is its own request: each one is reserved before it is sent, and the turn settles what they used', async () => {
    upstream(fail(429), answer('Refunds go to your wallet.'));
    const p = await person();
    const r = await say(p, 'how do refunds work?', 'a-1');
    expect(r.status).toBe(200);
    expect(r.body.assistantMessage).toMatchObject({ kind: 'answer', text: 'Refunds go to your wallet.' });
    expect(calls).toEqual(['m/one', 'm/two']);
    const st = await today();
    expect(st).toMatchObject({ attempts: 2, turns: 1, heldTokens: 0, usedTokens: 120 }); // 429 charged nothing, the answer 100 + 20
    expect(await Usage.countDocuments({})).toBe(2);
  });

  test('a tool round trip is a second request, reserved like the first', async () => {
    upstream(tool('list_my_tickets'), answer('You have no open tickets.'));
    const p = await person();
    const r = await say(p, 'show my tickets', 'a-2');
    expect(r.body.assistantMessage.kind).toBe('answer');
    expect(calls).toHaveLength(2);
    expect(await today()).toMatchObject({ attempts: 2, usedTokens: 100 + 120 });
  });

  test('room for exactly one request: the fallback is refused BEFORE it is sent, so the cap is never passed', async () => {
    config.aiSupport.budget.dailyTokens = 3000; // one request's estimate
    upstream(fail(503), answer('never sent'));
    const p = await person();
    const r = await say(p, 'how do refunds work?', 'a-3');
    expect(r.status).toBe(200);
    expect(calls).toEqual(['m/one']); // the second model was never asked
    expect(r.body.assistantMessage).toMatchObject({ kind: 'unavailable' });
    expect(r.body.assistantMessage.text).toMatch(/busy/);
    const st = await today();
    expect(st).toMatchObject({ attempts: 1, refused: 1, refusedBusy: 1, heldTokens: 0 });
    // A request did reach the provider, so the person's turn stays counted.
    expect(await dayCount(p, 'a-3')).toBe(1);
  });

  test('three models failing with a reservation for one turn: never more requests than were reserved', async () => {
    config.aiSupport.budget.dailyTokens = 6000; // two requests
    upstream(fail(500), fail(500), fail(500), fail(500));
    const p = await person();
    await say(p, 'hello', 'a-4');
    expect(calls).toHaveLength(2);
    expect((await today()).attempts).toBe(2);
  });

  test('AI_SUPPORT_MAX_ATTEMPTS_PER_TURN=1: exactly one provider request, whatever the fallbacks and tools', async () => {
    config.aiSupport.maxAttemptsPerTurn = 1;
    upstream(fail(429), answer('never sent'));
    const p = await person();
    const r = await say(p, 'hello', 'a-5');
    expect(calls).toEqual(['m/one']);
    expect(r.body.assistantMessage.kind).toBe('unavailable');
    calls = [];
    upstream(tool('list_my_tickets'), answer('never sent'));
    await say(p, 'show my tickets', 'a-5b');
    expect(calls).toHaveLength(1); // the tool round trip would have been a second request
    expect(await Usage.countDocuments({})).toBe(2); // one row per request actually made
  });

  test('a budget store that fails between requests stops the turn before the next request is sent', async () => {
    const p = await person();
    upstream(fail(429), answer('never sent'));
    const first = global.fetch;
    // Redis goes away right after the first request: the second one cannot be reserved, so it is not sent.
    global.fetch = jest.fn(async (...args) => { const res = await first(...args); limiter.deps.isReady = () => false; return res; });
    const r = await say(p, 'hello', 'a-6');
    limiter.deps.isReady = () => true;
    expect(calls).toEqual(['m/one']);
    expect(r.body.assistantMessage).toMatchObject({ kind: 'unavailable', retryable: true });
  });
});

describe('the person is not charged for work that never reached the provider', () => {
  test('budget refused up front: 429, no request, the account turn is given back; a later retry is charged once', async () => {
    config.aiSupport.budget.dailyTokens = 2000; // less than one request
    upstream();
    const p = await person();
    const r = await say(p, 'hello', 'g-1');
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('AI_BUDGET_EXHAUSTED');
    expect(r.body).not.toHaveProperty('totals');
    expect(calls).toHaveLength(0);
    expect(await dayCount(p, 'g-1')).toBe(0);
    config.aiSupport.budget.dailyTokens = 1_000_000;
    upstream(answer('ok'));
    expect((await say(p, 'hello', 'g-1')).status).toBe(200);
    expect(await dayCount(p, 'g-1')).toBe(1);
  });

  test('busy (the rest is held by requests in flight): 429 AI_BUDGET_BUSY with a retry time, not "used up"', async () => {
    config.aiSupport.budget.dailyTokens = 3000;
    await budget.reserve({ conversationId: 'other', clientMessageId: 'in-flight' }); // someone else's request holds it all
    upstream();
    const p = await person();
    const r = await say(p, 'hello', 'g-2');
    expect(r.status).toBe(429);
    expect(r.body).toMatchObject({ code: 'AI_BUDGET_BUSY', retryAfterMs: 30000 });
    expect(await dayCount(p, 'g-2')).toBe(0);
    await new Promise((res) => setTimeout(res, 50));
    const OpsAlert = require('../src/modules/admin/ops-alerts').OpsAlert;
    expect(await OpsAlert.countDocuments({ openKey: /^ai-support:budget-exhausted:/ })).toBe(0);
    expect(await OpsAlert.findOne({ openKey: /^ai-support:budget-busy:/ }).lean()).toMatchObject({ urgent: false });
  });

  test('the breaker is resting (nothing sent): the reply offers a retry and the account turn is given back', async () => {
    if (!(breaker.stateOf(BREAKER_KEY).openUntil > Date.now())) {
      // Open it the way production does: five outages in a row.
      upstream(fail(503), fail(503), fail(503), fail(503), fail(503), fail(503), fail(503), fail(503), fail(503));
      const warm = await person();
      for (let i = 0; i < 3; i += 1) await say(warm, 'x', `warm-${i}`);
    }
    expect(breaker.stateOf(BREAKER_KEY).openUntil).toBeGreaterThan(Date.now());
    calls = [];
    upstream();
    const p = await person();
    const r = await say(p, 'hello', 'g-3');
    expect(r.body.assistantMessage).toMatchObject({ kind: 'unavailable', retryable: true });
    expect(calls).toHaveLength(0);
    expect(await dayCount(p, 'g-3')).toBe(0);
  });
});
