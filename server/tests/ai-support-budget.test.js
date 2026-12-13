// The assistant's platform-wide daily budget (ai-support/budget.js), its usage accounting (usage.js)
// and its alerts (alerts.js), against the in-process Redis (ioredis-mock, which runs the same Lua)
// and an in-memory MongoDB. No model is called: usage comes from hand-written attempts.
// The same scripts run against a real redis-server in ai-support-redis.integration.test.js.
const { startMongo, stopMongo } = require('./helpers');
const config = require('../src/config');
const limiter = require('../src/modules/ai-support/limiter');
const budget = require('../src/modules/ai-support/budget');
const usage = require('../src/modules/ai-support/usage');
const alerts = require('../src/modules/ai-support/alerts');
const pricing = require('../src/modules/ai-support/pricing');

jest.setTimeout(60000);
const redis = () => require('../src/config/redis').redis;
const saved = { ...config.aiSupport, budget: { ...config.aiSupport.budget } };
const realDeps = { ...limiter.deps };
let OpsAlert; let Usage;

beforeAll(async () => {
  await startMongo();
  OpsAlert = require('../src/modules/admin/ops-alerts').OpsAlert;
  Usage = require('../src/modules/ai-support/usage.model');
});
afterAll(async () => {
  Object.assign(config.aiSupport, saved);
  Object.assign(limiter.deps, realDeps);
  await stopMongo();
});
// Every budget step (reserve, settle, the purge of expired holds, the UTC day) reads Date.now(). The suite
// freezes the clock at T0 so a settle that defaults its time (usage.settleTurn) lands on T0's day, not
// whenever the suite happens to run. Only Date is faked: the Redis/Mongo drivers and the 1.5 s command
// timeout still need real timers. Restored after every test, also one that fails.
const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
const REAL_TIMERS = ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'];
afterEach(() => { jest.useRealTimers(); });

beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: REAL_TIMERS }).setSystemTime(T0);
  Object.assign(config.aiSupport, { ...saved, models: ['m/cheap', 'm/dear'], pricing: '', budget: { dailyTokens: 90_000, dailyCost: 0, warnPct: 80, callTokens: 3000 } });
  config.env = 'test';
  Object.assign(limiter.deps, realDeps, { isReady: () => true });
  budget.TIMING.holdMs = 120_000;
  alerts.reset();
  await redis().flushall();
  await OpsAlert.deleteMany({});
  await Usage.deleteMany({});
});

const hold = (n, now = T0) => budget.reserve({ conversationId: 'c1', clientMessageId: `m${n}`, now });
const flush = () => new Promise((r) => setTimeout(r, 50));

describe('reserve and settle', () => {
  test('a turn takes its admission hold (no request is sent on it alone), then is charged what it used', async () => {
    const h = await hold(1);
    expect(h).toMatchObject({ outcome: 'ok', day: '2026-12-10', estimate: { tokens: 3000, nano: 0 } });
    expect(h.totals).toMatchObject({ usedTokens: 0, heldTokens: 3000 });
    const s = await budget.settle(h, { tokens: 1234 }, T0 + 1000);
    expect(s).toMatchObject({ outcome: 'ok', totals: { usedTokens: 1234, heldTokens: 0 } });
    const st = await budget.status('2026-12-10');
    // attempts counts provider requests, each held by extend; the admission hold is not one.
    expect(st).toMatchObject({ usedTokens: 1234, heldTokens: 0, turns: 1, attempts: 0, expiredHolds: 0, refused: 0 });
  });

  test('a retry of the same message reuses its hold; settling twice charges once', async () => {
    const a = await hold(1);
    const b = await hold(1);
    expect(b.outcome).toBe('reused');
    expect(b.totals.heldTokens).toBe(3000);
    await budget.settle(a, { tokens: 500 }, T0 + 10);
    const again = await budget.settle(a, { tokens: 500 }, T0 + 20);
    expect(again.outcome).toBe('gone');
    expect((await budget.status('2026-12-10')).usedTokens).toBe(500);
  });
});

describe('limits', () => {
  test('the token limit refuses a request that would pass it, holding nothing; settling frees room', async () => {
    config.aiSupport.budget.dailyTokens = 30_000;
    const holds = [];
    for (let i = 0; i < 10; i += 1) holds.push(await hold(i)); // 10 x 3000 = 30 000, exactly the limit
    // The room is HELD by requests in flight, not spent: refused as busy (temporary), never as used up.
    await expect(hold(99)).rejects.toMatchObject({ status: 429, code: 'AI_BUDGET_BUSY', limit: 'tokens' });
    const st = await budget.status('2026-12-10');
    expect(st).toMatchObject({ heldTokens: 30_000, usedTokens: 0, refused: 1, refusedBusy: 1, turns: 10, state: 'busy', remainingTokens: 0, settledShare: 0, share: 1 });
    // Turns that used less than they held give the rest back: one settled frees 2000, not enough for 3000; two are.
    await budget.settle(holds[0], { tokens: 1000 }, T0 + 1);
    await expect(hold(100)).rejects.toMatchObject({ code: 'AI_BUDGET_BUSY' });
    await budget.settle(holds[1], { tokens: 1000 }, T0 + 2);
    await expect(hold(101)).resolves.toMatchObject({ outcome: 'ok' });
  });

  test('settled spend that leaves no room is "used up" (AI_BUDGET_EXHAUSTED), told apart from "busy"', async () => {
    config.aiSupport.budget.dailyTokens = 10_000;
    const a = await hold(1);
    await budget.settle(a, { tokens: 7500 }, T0 + 1); // 7500 spent: 2500 left, less than one request's 3000
    await expect(hold(2)).rejects.toMatchObject({ status: 429, code: 'AI_BUDGET_EXHAUSTED', limit: 'tokens' });
    const st = await budget.status('2026-12-10');
    expect(st).toMatchObject({ usedTokens: 7500, heldTokens: 0, state: 'spent', remainingTokens: 2500, refused: 1, refusedBusy: 0 });
    // The refusal names no figures to the person: day and totals are for the alerts only.
    const e = await hold(3).catch((x) => x);
    expect(JSON.parse(JSON.stringify({ ...e }))).not.toHaveProperty('totals');
    expect(e.totals).toMatchObject({ usedTokens: 7500 });
  });

  test('concurrent turns: exactly as many as fit get a hold, the rest are refused, nothing is over-held', async () => {
    config.aiSupport.budget.dailyTokens = 30_000;
    const results = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => hold(i)));
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    expect(ok.length).toBe(10);
    expect(refused.every((r) => r.reason.code === 'AI_BUDGET_BUSY')).toBe(true);
    expect((await budget.status('2026-12-10')).heldTokens).toBe(30_000);
  });

  test('a money limit holds money at the dearest configured price and refuses past it', async () => {
    config.aiSupport.pricing = JSON.stringify({ 'm/cheap': { input: 0.1, output: 0.4 }, 'm/dear': { input: 1, output: 2 } });
    Object.assign(config.aiSupport.budget, { dailyTokens: 0, dailyCost: 0.05 });
    Object.assign(config.aiSupport.budget, { dailyCost: 0.015 });
    // 3000 tokens at 2 per million = 0.006 per request: two fit in 0.015, the third does not (held, so busy).
    const a = await hold(1);
    expect(a.estimate).toEqual({ tokens: 3000, nano: 6_000_000 });
    await hold(2);
    await expect(hold(3)).rejects.toMatchObject({ code: 'AI_BUDGET_BUSY', limit: 'cost' });
    await budget.settle(a, { tokens: 1000, nano: pricing.costNano('m/cheap', 800, 200) }, T0 + 5);
    // 0.1 per million is 100 nano-units a token: 800 x 100 + 200 x 400.
    expect((await budget.status('2026-12-10')).usedNano).toBe(160_000);
  });

  test('a money limit with a model that has no price, or prices that do not parse, refuses to answer (503)', async () => {
    Object.assign(config.aiSupport.budget, { dailyCost: 10 });
    config.aiSupport.pricing = JSON.stringify({ 'm/cheap': { input: 0.1, output: 0.4 } });
    expect(budget.configured()).toMatchObject({ ok: false });
    await expect(hold(1)).rejects.toMatchObject({ status: 503, code: 'AI_BUDGET_UNAVAILABLE' });
    config.aiSupport.pricing = '{not json';
    expect(budget.configured().reason).toMatch(/not valid JSON/);
    config.aiSupport.pricing = JSON.stringify({ 'm/cheap': { input: 'cheap', output: 1 }, 'm/dear': { input: 1, output: 2 } });
    expect(budget.configured().ok).toBe(false);
    expect(await redis().keys('aisup:{aisup-global}*')).toEqual([]);
  });

  test('production with no limit at all does not answer; outside production no limit means no platform cap', async () => {
    Object.assign(config.aiSupport.budget, { dailyTokens: 0, dailyCost: 0 });
    config.env = 'production';
    expect(budget.configured()).toEqual({ ok: false, reason: 'no_limit_in_production' });
    await expect(hold(1)).rejects.toMatchObject({ status: 503, code: 'AI_BUDGET_UNAVAILABLE', reason: 'no_limit_in_production' });
    config.env = 'development';
    await expect(hold(1)).resolves.toMatchObject({ outcome: 'ok' });
  });
});

describe('days and lost holds', () => {
  test('the day is the UTC date: a turn started before midnight settles into its own day; the new day starts empty', async () => {
    const late = Date.UTC(2026, 11, 10, 23, 59, 59, 900);
    const h = await hold(1, late);
    expect(h.day).toBe('2026-12-10');
    await budget.settle(h, { tokens: 700 }, late + 500); // lands after midnight
    expect((await budget.status('2026-12-10')).usedTokens).toBe(700);
    expect(await budget.status('2026-12-11')).toMatchObject({ usedTokens: 0, heldTokens: 0, turns: 0 });
    const next = await hold(2, Date.UTC(2026, 11, 11, 0, 0, 0, 1));
    expect(next).toMatchObject({ day: '2026-12-11', totals: { heldTokens: 3000, usedTokens: 0 } });
    // India is 05:30 ahead: 04:00 IST on the 11th is still the 10th in UTC.
    expect(budget.utcDay(Date.UTC(2026, 11, 10, 22, 30))).toBe('2026-12-10');
  });

  test('a hold never settled (a crash) expires and is charged in full; a late settle cannot charge it again', async () => {
    budget.TIMING.holdMs = 1000;
    const lost = await hold(1);
    const later = T0 + 5000;
    await hold(2, later); // any later step purges expired holds
    const st = await budget.status('2026-12-10');
    expect(st).toMatchObject({ usedTokens: 3000, heldTokens: 3000, expiredHolds: 1 });
    expect((await budget.settle(lost, { tokens: 10 }, later + 1)).outcome).toBe('gone');
    expect((await budget.status('2026-12-10')).usedTokens).toBe(3000);
  });

  test('keys expire on their own, within three days', async () => {
    await hold(1);
    for (const k of budget.keysFor('2026-12-10')) {
      const ttl = await redis().ttl(k);
      expect(ttl).toBeGreaterThan(2 * 86400);
      expect(ttl).toBeLessThanOrEqual(3 * 86400);
    }
  });
});

describe('when Redis fails', () => {
  test('not connected, a script error or no answer within 1.5 s: 503, no model call; it recovers on its own', async () => {
    limiter.deps.isReady = () => false;
    await expect(hold(1)).rejects.toMatchObject({ status: 503, code: 'AI_BUDGET_UNAVAILABLE', reason: 'redis' });
    limiter.deps.isReady = () => true;
    const broken = { status: 'ready', defineCommand() {}, aisupBudgetReserve: async () => { throw new Error('ERR'); } };
    limiter.deps.client = () => broken;
    await expect(hold(1)).rejects.toMatchObject({ code: 'AI_BUDGET_UNAVAILABLE', reason: 'script' });
    const silent = { status: 'ready', defineCommand() {}, aisupBudgetReserve: () => new Promise(() => {}) };
    limiter.deps.client = () => silent;
    const started = performance.now(); // Date is frozen at T0; elapsed time is measured on the real clock
    await expect(hold(1)).rejects.toMatchObject({ code: 'AI_BUDGET_UNAVAILABLE', reason: 'timeout' });
    expect(performance.now() - started).toBeLessThan(budget.COMMAND_TIMEOUT_MS + 1000);
    // Recovery: the next turn with Redis back is held normally.
    limiter.deps.client = realDeps.client;
    await expect(hold(2)).resolves.toMatchObject({ outcome: 'ok' });
  });

  test('a settle that cannot reach Redis is logged and alerted, never thrown; usage is still recorded', async () => {
    const h = await hold(1);
    limiter.deps.isReady = () => false;
    const charge = await usage.settleTurn(h, [{ provider: 'openrouter', model: 'm/cheap', outcome: 'ok', usage: { promptTokens: 100, completionTokens: 20 }, latencyMs: 5 }], { conversationId: null });
    expect(charge.tokens).toBe(120);
    await flush();
    expect(await OpsAlert.findOne({ openKey: 'ai-support:accounting:settle' }).lean()).toMatchObject({ type: 'ai_support' });
    expect(await Usage.countDocuments({ day: '2026-12-10' })).toBe(1);
    // The hold was not released: it stays held, and is charged at its estimate when it expires.
    limiter.deps.isReady = () => true;
    expect((await budget.status('2026-12-10')).heldTokens).toBe(3000);
  });
});

describe('every outbound request holds its own computed maximum', () => {
  const { inputBound } = require('../src/modules/ai-support/request-bound');
  const sys = (chars) => ({ role: 'system', content: 'r'.repeat(chars) });
  const msg = (role, chars) => ({ role, content: 'x'.repeat(chars) });
  const req = (messages, extra = {}) => ({ model: 'm/cheap', json: true, messages, maxTokens: 700, ...extra });
  const held = async () => (await budget.status('2026-12-10')).heldTokens;

  test('extend holds the request\'s input bound plus its max_tokens; settle releases all of it and charges what was used', async () => {
    const h = await hold(1); // the admission hold: 3000
    const r1 = await budget.extend(h, { inputTokens: 5000, wantOut: 700, minOut: 256, model: 'm/cheap', credit: { tokens: 3000, nano: 0 } }, T0 + 10);
    expect(r1).toMatchObject({ out: 700, added: { tokens: 2700 } }); // 5700, of which 3000 was already held as credit
    const r2 = await budget.extend(h, { inputTokens: 6000, wantOut: 700, minOut: 256, model: 'm/cheap' }, T0 + 20);
    expect(r2).toMatchObject({ out: 700, added: { tokens: 6700 } });
    let st = await budget.status('2026-12-10');
    expect(st).toMatchObject({ heldTokens: 3000 + 2700 + 6700, turns: 1, attempts: 2 });
    await budget.settle(h, { tokens: 2500 }, T0 + 30);
    st = await budget.status('2026-12-10');
    expect(st).toMatchObject({ heldTokens: 0, usedTokens: 2500 });
  });

  test('the gate holds exactly the bound of the messages being sent: long history, large system instructions, large tool results', async () => {
    const h = await hold(1);
    const gate = budget.attemptGate(h);
    const history = Array.from({ length: 10 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', 3900));
    const big = [sys(20_000), ...history, msg('user', 500), msg('assistant', 80), msg('user', 6000)]; // a tool call and a 6000-char result
    const g = await gate.beforeAttempt(req(big));
    expect(g.maxTokens).toBe(700);
    expect(g.reserved.input).toBe(inputBound(big, { json: true }));
    expect(g.reserved.input).toBeGreaterThan(20_000 + 39_000 + 6_500); // every byte of every part is counted
    expect(g.reserved.tokens).toBe(g.reserved.input + 700);
    expect(await held()).toBe(g.reserved.tokens); // the 3000 admission credit is part of it, not extra
    expect(g.messages).toBe(big); // nothing trimmed when it fits
  });

  test('multiple tool rounds: each round holds its own, larger maximum; the total held is their sum', async () => {
    const h = await hold(1);
    const gate = budget.attemptGate(h);
    const m1 = [sys(4000), msg('user', 200)];
    const m2 = [...m1, msg('assistant', 60), msg('user', 3000)];
    const m3 = [...m2, msg('assistant', 60), msg('user', 3000)];
    const grants = [];
    for (const m of [m1, m2, m3]) grants.push(await gate.beforeAttempt(req(m)));
    expect(grants[1].reserved.tokens).toBeGreaterThan(grants[0].reserved.tokens);
    expect(grants[2].reserved.tokens).toBeGreaterThan(grants[1].reserved.tokens);
    expect(await held()).toBe(grants.reduce((s2, g) => s2 + g.reserved.tokens, 0));
    expect((await budget.status('2026-12-10')).attempts).toBe(3);
  });

  test('max_tokens is clamped to what the room left can pay for, and the request is refused when not even the minimum fits', async () => {
    const m = [sys(4000), msg('user', 200)];
    const input = inputBound(m, { json: true });
    config.aiSupport.budget.dailyTokens = input + 400; // room for 400 output tokens, less than the 700 wanted
    const h = await hold(1);
    const gate = budget.attemptGate(h);
    const g = await gate.beforeAttempt(req(m));
    expect(g.maxTokens).toBe(400);
    expect(await held()).toBe(input + 400); // exactly the limit, never past it
    await expect(gate.beforeAttempt(req(m))).rejects.toMatchObject({ code: 'AI_BUDGET_BUSY' });
    expect(gate).toMatchObject({ sent: 1 });
    expect(gate.refusal.code).toBe('AI_BUDGET_BUSY');
    expect(await held()).toBe(input + 400);
  });

  test('budget exhausted before a provider request: refused, nothing more held, the request is never sent', async () => {
    config.aiSupport.budget.dailyTokens = 12_000;
    const a = await hold(1);
    await budget.settle(a, { tokens: 9000 }, T0 + 1); // 9000 spent: 3000 left
    const h = await hold(2); // the 3000 admission still fits
    const gate = budget.attemptGate(h);
    await expect(gate.beforeAttempt(req([sys(4000), msg('user', 100)]))).rejects.toMatchObject({ status: 429, code: 'AI_BUDGET_EXHAUSTED' });
    expect(gate.sent).toBe(0);
    expect((await budget.status('2026-12-10')).heldTokens).toBe(3000); // only the admission hold, released at settle
  });

  test('too little room for the history: it is dropped and the request is held without it; never the system or the question', async () => {
    const past = [msg('user', 3000), msg('assistant', 3000)];
    const m = [sys(4000), ...past, msg('user', 200)];
    const lean = [m[0], m[3]];
    config.aiSupport.budget.dailyTokens = inputBound(lean, { json: true }) + 700; // fits without the history only
    const h = await hold(1);
    const gate = budget.attemptGate(h);
    gate.trimmable = new Set(past);
    const g = await gate.beforeAttempt(req(m));
    expect(g.messages).toEqual(lean);
    expect(g.reserved.input).toBe(inputBound(lean, { json: true }));
  });

  test('a configured context window: history is trimmed oldest first to fit; a request that cannot fit is refused (AI_REQUEST_TOO_LARGE)', async () => {
    const past = [msg('user', 3000), msg('assistant', 3000), msg('user', 3000), msg('assistant', 3000)];
    const m = [sys(2000), ...past, msg('user', 100)];
    const keep = [m[0], past[2], past[3], m[5]];
    config.aiSupport.modelLimits = JSON.stringify({ 'm/cheap': { contextTokens: inputBound(keep, { json: true }) + 300, maxOutputTokens: 500 } });
    const h = await hold(1);
    const gate = budget.attemptGate(h);
    gate.trimmable = new Set(past);
    const g = await gate.beforeAttempt(req(m));
    expect(g.messages).toEqual(keep); // the two oldest dropped
    expect(g.maxTokens).toBe(300); // what is left of the window, under the model's own 500
    config.aiSupport.modelLimits = JSON.stringify({ 'm/cheap': { contextTokens: 1000 } });
    await expect(budget.attemptGate(await hold(2)).beforeAttempt(req([sys(5000), msg('user', 10)]))).rejects.toMatchObject({ code: 'AI_REQUEST_TOO_LARGE' });
    config.aiSupport.modelLimits = 'not json';
    expect(budget.configured()).toMatchObject({ ok: false, reason: expect.stringMatching(/^model_limits/) });
    config.aiSupport.modelLimits = '';
  });

  test('a money limit holds each request at ITS model\'s prices, input and output apart', async () => {
    config.aiSupport.pricing = JSON.stringify({ 'm/cheap': { input: 0.1, output: 0.4 }, 'm/dear': { input: 3, output: 15 } });
    config.aiSupport.budget = { ...config.aiSupport.budget, dailyTokens: 0, dailyCost: 1 };
    const h = await hold(1);
    const gate = budget.attemptGate(h);
    const m = [sys(1000), msg('user', 100)];
    const input = inputBound(m, { json: true });
    const cheap = await gate.beforeAttempt(req(m, { model: 'm/cheap' }));
    const dear = await gate.beforeAttempt(req(m, { model: 'm/dear' }));
    expect(cheap.reserved.nano).toBe(input * 100 + 700 * 400);
    expect(dear.reserved.nano).toBe(input * 3000 + 700 * 15000);
  });

  test('AI_SUPPORT_MAX_ATTEMPTS_PER_TURN caps the requests in one turn, before any reservation', async () => {
    const h = await hold(1);
    const gate = budget.attemptGate(h, { maxAttempts: 1 });
    await gate.beforeAttempt(req([sys(100), msg('user', 10)]));
    await expect(gate.beforeAttempt(req([sys(100), msg('user', 10)]))).rejects.toMatchObject({ code: 'AI_ATTEMPT_LIMIT', max: 1 });
    expect((await budget.status('2026-12-10')).attempts).toBe(1);
  });

  test('concurrent requests across turns never hold more than the limit', async () => {
    const m = [sys(4000), msg('user', 200)];
    const each = inputBound(m, { json: true }) + 700;
    config.aiSupport.budget.dailyTokens = 15_000 + 5 * each; // five admission holds, and room for exactly five requests beyond them
    const holds = [];
    for (let i = 0; i < 5; i += 1) holds.push(await hold(i)); // 15 000 held
    const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => budget.extend(holds[i % 5], { inputTokens: each - 700, wantOut: 700, minOut: 700, model: 'm/cheap' }, T0 + i)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    expect((await budget.status('2026-12-10')).heldTokens).toBe(15_000 + 5 * each);
  });

  test('a fallback after a failed request holds again; the failed one is released at settle and charged nothing', async () => {
    const h = await hold(1);
    const gate = budget.attemptGate(h);
    const m = [sys(3000), msg('user', 100)];
    const a1 = await gate.beforeAttempt(req(m, { model: 'm/cheap' }));
    const a2 = await gate.beforeAttempt(req(m, { model: 'm/dear' }));
    expect(await held()).toBe(a1.reserved.tokens + a2.reserved.tokens);
    await usage.settleTurn(h, [
      { model: 'm/cheap', outcome: 'UPSTREAM', sent: true, usage: null, reserved: a1.reserved },
      { model: 'm/dear', outcome: 'ok', sent: true, usage: { promptTokens: 900, completionTokens: 100 }, reserved: a2.reserved },
    ]);
    const st = await budget.status('2026-12-10');
    expect(st).toMatchObject({ heldTokens: 0, usedTokens: 1000, overrunTokens: 0 });
  });

  test('an extend that cannot reach Redis refuses (503): the request is not sent', async () => {
    const h = await hold(1);
    const gate = budget.attemptGate(h);
    await gate.beforeAttempt(req([sys(100), msg('user', 10)]));
    limiter.deps.isReady = () => false;
    await expect(gate.beforeAttempt(req([sys(100), msg('user', 10)]))).rejects.toMatchObject({ status: 503, code: 'AI_BUDGET_UNAVAILABLE', reason: 'redis' });
    expect(gate.sent).toBe(1);
  });
});

describe('settlement never exceeds what was held', () => {
  const m = [{ role: 'system', content: 's'.repeat(2000) }, { role: 'user', content: 'q' }];
  async function oneRequest() {
    const h = await hold(1);
    const gate = budget.attemptGate(h);
    const g = await gate.beforeAttempt({ model: 'm/cheap', json: true, messages: m, maxTokens: 700 });
    return { h, g };
  }

  test('usage that approaches the hold is charged exactly; nothing is left held', async () => {
    const { h, g } = await oneRequest();
    const prompt = g.reserved.input - 1; const completion = g.reserved.output; // one token under the maximum
    const c = await usage.settleTurn(h, [{ model: 'm/cheap', outcome: 'ok', sent: true, usage: { promptTokens: prompt, completionTokens: completion }, reserved: g.reserved }]);
    expect(c.tokens).toBe(prompt + completion);
    expect(c.overTokens).toBe(0);
    expect(await budget.status('2026-12-10')).toMatchObject({ heldTokens: 0, usedTokens: prompt + completion, overrunTokens: 0 });
  });

  test('usage reported beyond the hold: charged at the hold, the excess is an overrun counted against the limit and alerted', async () => {
    const { h, g } = await oneRequest();
    const c = await usage.settleTurn(h, [{ model: 'm/cheap', outcome: 'ok', sent: true, usage: { promptTokens: g.reserved.input + 500, completionTokens: g.reserved.output }, reserved: g.reserved }]);
    expect(c.rows[0]).toMatchObject({ chargedTokens: g.reserved.tokens, overrunTokens: 500, reservedTokens: g.reserved.tokens });
    const st = await budget.status('2026-12-10');
    expect(st).toMatchObject({ heldTokens: 0, overrunTokens: 500, usedTokens: g.reserved.tokens + 500 });
    await flush();
    expect(await OpsAlert.findOne({ openKey: 'ai-support:accounting:reservation_overrun' }).lean()).toBeTruthy();
    expect((await Usage.findOne({}).lean())).toMatchObject({ chargedTokens: g.reserved.tokens, overrunTokens: 500 });
  });

  test('no usage reported, or a timeout: charged the whole hold (the maximum), never more', async () => {
    const { h, g } = await oneRequest();
    const c = usage.chargeOf([
      { model: 'm/cheap', outcome: 'ok', sent: true, usage: null, reserved: g.reserved },
      { model: 'm/cheap', outcome: 'TIMEOUT', sent: true, usage: null, reserved: g.reserved },
      { model: 'm/cheap', outcome: 'ok', sent: true, usage: { promptTokens: 10, completionTokens: null }, reserved: g.reserved },
    ]);
    expect(c.rows.map((r) => r.chargedTokens)).toEqual([g.reserved.tokens, g.reserved.tokens, 10 + g.reserved.output]);
    expect(c.overTokens).toBe(0);
    await budget.settle(h, { tokens: 0 });
  });

  test('the admin snapshot charges expired holds first, so it never shows a dead hold as held', async () => {
    budget.TIMING.holdMs = 1000;
    await hold(1);
    expect((await budget.status('2026-12-10')).heldTokens).toBe(3000);
    jest.setSystemTime(T0 + 5000);
    const st = await budget.status('2026-12-10', T0 + 5000);
    expect(st).toMatchObject({ heldTokens: 0, usedTokens: 3000, expiredHolds: 1 });
  });
});

describe('what a request is charged', () => {
  const a = (outcome, extra = {}) => ({ provider: 'openrouter', model: 'm/cheap', outcome, sent: true, usage: null, ...extra });
  test('reported tokens when there are any; the per-call estimate when an answer came without them, or timed out', () => {
    config.aiSupport.pricing = JSON.stringify({ 'm/cheap': { input: 0.1, output: 0.4 } });
    const c = usage.chargeOf([
      a('ok', { usage: { promptTokens: 1000, completionTokens: 200 } }),
      a('ok'),                                         // usage missing
      a('TIMEOUT'),                                    // may have been billed
      a('EMPTY', { usage: { promptTokens: 50, completionTokens: 0 } }),
      a('RATE_LIMITED'), a('UNAVAILABLE'), a('REJECTED'), a('UPSTREAM'),
      a('RESTING', { sent: false }),
      a('ok', { model: 'm/unpriced', usage: { promptTokens: 10, completionTokens: 10 } }),
    ]);
    expect(c.rows.map((r) => [r.chargedTokens, r.estimated])).toEqual([
      [1200, false], [3000, true], [3000, true], [50, false], [0, false], [0, false], [0, false], [0, false], [0, false], [20, false],
    ]);
    // 1000 x 100 + 200 x 400 nano = 180 000 nano (0.00018); estimates at the dearer 0.4 rate: 3000 x 400 = 1 200 000 nano.
    expect(c.rows[0].costNano).toBe(180_000);
    expect(c.rows[1].costNano).toBe(1_200_000);
    expect(c.rows[9].costNano).toBeNull();
    expect(c.tokens).toBe(1200 + 3000 + 3000 + 50 + 20);
  });

  test('partial counts are never charged as an exact zero: a total is used, a missing side is estimated', () => {
    config.aiSupport.pricing = JSON.stringify({ 'm/cheap': { input: 0.1, output: 0.4 } });
    config.aiSupport.maxTokens = 700;
    const c = usage.chargeOf([
      a('ok', { usage: { promptTokens: 1000, completionTokens: null, totalTokens: 1300 } }), // total: completion is 300, exact
      a('ok', { usage: { promptTokens: 1000, completionTokens: null, totalTokens: null } }), // no completion: the output cap
      a('ok', { usage: { promptTokens: null, completionTokens: 200, totalTokens: null } }), // no prompt: the per-call estimate
      a('ok', { usage: { promptTokens: null, completionTokens: null, totalTokens: 900 } }), // total only: split unknown
      a('ok', { usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }),          // a real, reported zero
    ]);
    expect(c.rows.map((r) => [r.chargedTokens, r.estimated])).toEqual([[1300, false], [1700, true], [3200, true], [900, true], [0, false]]);
    expect(c.rows[0].costNano).toBe(1000 * 100 + 300 * 400);
    expect(c.rows[3].costNano).toBe(900 * 400); // the dearer rate when the split is unknown
    expect(usage.tokensOf(null)).toBeNull();
  });

  test('each attempt is stored as a row with counts only, and shows in the daily and monthly totals', async () => {
    config.aiSupport.pricing = JSON.stringify({ 'm/cheap': { input: 0.1, output: 0.4 } });
    const h = await hold(1);
    await usage.settleTurn(h, [
      a('TIMEOUT', { latencyMs: 15000 }),
      a('ok', { usage: { promptTokens: 1000, completionTokens: 200, providerCost: 0.00019 }, responseModel: 'm/cheap-2026', latencyMs: 900 }),
    ], { owner: { kind: 'user', id: '64b000000000000000000001' } });
    const rows = await Usage.find({}).sort({ createdAt: 1 }).lean();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ day: '2026-12-10', model: 'm/cheap', responseModel: 'm/cheap-2026', outcome: 'ok', promptTokens: 1000, completionTokens: 200, chargedTokens: 1200, costNano: 180_000, currency: 'USD', providerCost: 0.00019, estimated: false });
    expect(Object.keys(rows[1])).not.toEqual(expect.arrayContaining(['text', 'messages', 'prompt']));
    expect((await budget.status('2026-12-10')).usedTokens).toBe(4200);
    const sum = await usage.summary({ days: 2, now: T0 });
    expect(sum.days[0]).toMatchObject({ day: '2026-12-10', requests: 2, answered: 1, failed: 1, chargedTokens: 4200, estimated: 1 });
    expect(sum.days[0].cost).toBeCloseTo((180_000 + 1_200_000) / 1e9, 12);
    expect(sum.months[0]).toMatchObject({ month: '2026-12', requests: 2 });
    expect(sum.budget.today).toMatchObject({ day: '2026-12-10', usedTokens: 4200 });
  });
});

describe('alerts', () => {
  test('one warning per day past the threshold, one urgent alert when used up, however often they fire', async () => {
    await Promise.all([alerts.budgetShare('2026-12-10', 0.85, 80), alerts.budgetShare('2026-12-10', 0.9, 80)]);
    await alerts.budgetShare('2026-12-10', 0.5, 80);
    await alerts.budgetShare('2026-12-10', 1, 80);
    await alerts.budgetExhausted('2026-12-10');
    await flush();
    const open = await OpsAlert.find({ type: 'ai_support' }).lean();
    expect(open.map((x) => x.openKey).sort()).toEqual(['ai-support:budget-exhausted:2026-12-10', 'ai-support:budget-warn:2026-12-10']);
    expect(open.find((x) => x.openKey.includes('exhausted')).urgent).toBe(true);
  });

  test('the warning counts settled spend; holds are reported beside it; a busy refusal never says "used up"', async () => {
    Object.assign(config.aiSupport.budget, { dailyTokens: 10_000 });
    await alerts.budgetShare('2026-12-10', { usedTokens: 1000, heldTokens: 9000, usedNano: 0, heldNano: 0 }, 80); // 10% spent, 90% held
    await alerts.budgetBusy('2026-12-10', { usedTokens: 1000, heldTokens: 9000, usedNano: 0, heldNano: 0 });
    await flush();
    expect(await OpsAlert.countDocuments({ openKey: /^ai-support:budget-(warn|exhausted):/ })).toBe(0);
    const b = await OpsAlert.findOne({ openKey: 'ai-support:budget-busy:2026-12-10' }).lean();
    expect(b).toMatchObject({ urgent: false });
    expect(b.body).toMatch(/temporary/);
    alerts.reset();
    await alerts.budgetShare('2026-12-10', { usedTokens: 8500, heldTokens: 1000, usedNano: 0, heldNano: 0 }, 80);
    await flush();
    const w = await OpsAlert.findOne({ openKey: 'ai-support:budget-warn:2026-12-10' }).lean();
    expect(w.title).toMatch(/85% of today's budget spent/);
    expect(w.body).toMatch(/another 10% is held/);
  });

  test('a burst of provider failures is one alert, and only once the threshold is met', async () => {
    config.aiSupport.failureAlert = 5;
    for (let i = 0; i < 4; i += 1) expect(alerts.turnFailed('TIMEOUT')).toBeNull();
    for (let i = 0; i < 50; i += 1) await alerts.turnFailed('TIMEOUT');
    await flush();
    expect(await OpsAlert.countDocuments({ openKey: 'ai-support:provider-failures' })).toBe(1);
  });

  test('production start-up with an unrecognised AI_SUPPORT_ENABLED: off, and ops is told once', async () => {
    config.env = 'production';
    Object.assign(config.aiSupport, { enabled: false, switchInvalid: true });
    await alerts.startupCheck();
    alerts.reset();
    await alerts.startupCheck();
    expect(await OpsAlert.countDocuments({ openKey: 'ai-support:switch-invalid' })).toBe(1);
    expect(await OpsAlert.countDocuments({ openKey: 'ai-support:enabled-in-production' })).toBe(0);
    config.aiSupport.switchInvalid = false;
  });

  test('production start-up with the assistant on raises one alert; with no enforceable budget it is urgent', async () => {
    config.env = 'production';
    config.aiSupport.enabled = false;
    expect(alerts.startupCheck()).toBeNull();
    config.aiSupport.enabled = true;
    await alerts.startupCheck();
    let a = await OpsAlert.findOne({ openKey: 'ai-support:enabled-in-production' }).lean();
    expect(a).toMatchObject({ urgent: false });
    alerts.reset();
    Object.assign(config.aiSupport.budget, { dailyTokens: 0, dailyCost: 0 });
    await alerts.startupCheck();
    a = await OpsAlert.findOne({ openKey: 'ai-support:enabled-in-production' }).lean();
    expect(a.urgent).toBe(true);
    expect(await OpsAlert.findOne({ openKey: 'ai-support:budget-config' }).lean()).toMatchObject({ urgent: true });
    expect(JSON.stringify(await OpsAlert.find({}).lean())).not.toMatch(/sk-|Bearer|OPENROUTER_API_KEY=/);
  });
});
