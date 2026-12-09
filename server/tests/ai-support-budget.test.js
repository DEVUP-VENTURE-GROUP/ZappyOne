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
beforeEach(async () => {
  Object.assign(config.aiSupport, { ...saved, models: ['m/cheap', 'm/dear'], pricing: '', budget: { dailyTokens: 90_000, dailyCost: 0, warnPct: 80, callTokens: 3000 } });
  config.env = 'test';
  Object.assign(limiter.deps, realDeps, { isReady: () => true });
  budget.TIMING.holdMs = 120_000;
  alerts.reset();
  await redis().flushall();
  await OpsAlert.deleteMany({});
  await Usage.deleteMany({});
});

const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
const hold = (n, now = T0) => budget.reserve({ conversationId: 'c1', clientMessageId: `m${n}`, now });
const flush = () => new Promise((r) => setTimeout(r, 50));

describe('reserve and settle', () => {
  test('a turn holds its estimate, then is charged what it used', async () => {
    const h = await hold(1);
    expect(h).toMatchObject({ outcome: 'ok', day: '2026-12-10', estimate: { tokens: 9000, nano: 0 } });
    expect(h.totals).toMatchObject({ usedTokens: 0, heldTokens: 9000 });
    const s = await budget.settle(h, { tokens: 1234 }, T0 + 1000);
    expect(s).toMatchObject({ outcome: 'ok', totals: { usedTokens: 1234, heldTokens: 0 } });
    const st = await budget.status('2026-12-10');
    expect(st).toMatchObject({ usedTokens: 1234, heldTokens: 0, turns: 1, expiredHolds: 0, refused: 0 });
  });

  test('a retry of the same message reuses its hold; settling twice charges once', async () => {
    const a = await hold(1);
    const b = await hold(1);
    expect(b.outcome).toBe('reused');
    expect(b.totals.heldTokens).toBe(9000);
    await budget.settle(a, { tokens: 500 }, T0 + 10);
    const again = await budget.settle(a, { tokens: 500 }, T0 + 20);
    expect(again.outcome).toBe('gone');
    expect((await budget.status('2026-12-10')).usedTokens).toBe(500);
  });
});

describe('limits', () => {
  test('the token limit refuses a turn that would pass it, holding nothing; settling frees room', async () => {
    const holds = [];
    for (let i = 0; i < 10; i += 1) holds.push(await hold(i)); // 10 x 9000 = 90 000, exactly the limit
    await expect(hold(99)).rejects.toMatchObject({ status: 429, code: 'AI_BUDGET_EXHAUSTED', limit: 'tokens' });
    const st = await budget.status('2026-12-10');
    expect(st).toMatchObject({ heldTokens: 90_000, refused: 1, turns: 10 });
    // Turns that used less than they held give the rest back: one settled frees 8000, not enough for 9000; two are.
    await budget.settle(holds[0], { tokens: 1000 }, T0 + 1);
    await expect(hold(100)).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED' });
    await budget.settle(holds[1], { tokens: 1000 }, T0 + 2);
    await expect(hold(101)).resolves.toMatchObject({ outcome: 'ok' });
  });

  test('concurrent turns: exactly as many as fit get a hold, the rest are refused, nothing is over-held', async () => {
    const results = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => hold(i)));
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    expect(ok.length).toBe(10);
    expect(refused.every((r) => r.reason.code === 'AI_BUDGET_EXHAUSTED')).toBe(true);
    expect((await budget.status('2026-12-10')).heldTokens).toBe(90_000);
  });

  test('a money limit holds money at the dearest configured price and refuses past it', async () => {
    config.aiSupport.pricing = JSON.stringify({ 'm/cheap': { input: 0.1, output: 0.4 }, 'm/dear': { input: 1, output: 2 } });
    Object.assign(config.aiSupport.budget, { dailyTokens: 0, dailyCost: 0.05 });
    // 9000 tokens at 2 per million = 0.018 per turn: two fit in 0.05, the third does not.
    const a = await hold(1);
    expect(a.estimate).toEqual({ tokens: 9000, nano: 18_000_000 });
    await hold(2);
    await expect(hold(3)).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', limit: 'cost' });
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
    expect(next).toMatchObject({ day: '2026-12-11', totals: { heldTokens: 9000, usedTokens: 0 } });
    // India is 05:30 ahead: 04:00 IST on the 11th is still the 10th in UTC.
    expect(budget.utcDay(Date.UTC(2026, 11, 10, 22, 30))).toBe('2026-12-10');
  });

  test('a hold never settled (a crash) expires and is charged in full; a late settle cannot charge it again', async () => {
    budget.TIMING.holdMs = 1000;
    const lost = await hold(1);
    const later = T0 + 5000;
    await hold(2, later); // any later step purges expired holds
    const st = await budget.status('2026-12-10');
    expect(st).toMatchObject({ usedTokens: 9000, heldTokens: 9000, expiredHolds: 1 });
    expect((await budget.settle(lost, { tokens: 10 }, later + 1)).outcome).toBe('gone');
    expect((await budget.status('2026-12-10')).usedTokens).toBe(9000);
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
    const started = Date.now();
    await expect(hold(1)).rejects.toMatchObject({ code: 'AI_BUDGET_UNAVAILABLE', reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(budget.COMMAND_TIMEOUT_MS + 1000);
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
    expect((await budget.status('2026-12-10')).heldTokens).toBe(9000);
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
