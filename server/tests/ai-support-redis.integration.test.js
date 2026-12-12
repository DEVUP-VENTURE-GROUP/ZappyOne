// AI limiter against a REAL Redis: a dedicated redis-server this file starts itself on 127.0.0.1 and
// a random port, with no persistence, and stops at the end. It never reads the REDIS_URL in .env.
// The rest of the app keeps the in-process mock; only the limiter is pointed at the real server,
// through limiter.deps.client, and its real readiness check (ioredis status 'ready') is used as is.
// The AI model is mocked: no OpenRouter call.
//
// Needs the redis-server binary (REDIS_SERVER_BIN, or redis-server on PATH). Without it the suite is
// skipped with a warning, unless AI_SUPPORT_REDIS_IT=required, which makes a missing binary a failure.
jest.mock('../src/modules/ai/provider', () => {
  const actual = jest.requireActual('../src/modules/ai/provider');
  return { ...actual, getProvider: () => ({ name: 'mock', enabled: () => true }), completeWithFallback: jest.fn() };
});

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const IORedis = require('ioredis');
const request = require('supertest');
const { startMongo, stopMongo } = require('./helpers');
const provider = require('../src/modules/ai/provider');
const config = require('../src/config');
const limiter = require('../src/modules/ai-support/limiter');
const budget = require('../src/modules/ai-support/budget');

function findRedisServer() {
  if (process.env.REDIS_SERVER_BIN) return process.env.REDIS_SERVER_BIN;
  try { return execFileSync('which', ['redis-server'], { encoding: 'utf8' }).trim() || null; } catch { return null; }
}
const BIN = findRedisServer();
if (!BIN) {
  if (process.env.AI_SUPPORT_REDIS_IT === 'required') throw new Error('redis-server not found, and AI_SUPPORT_REDIS_IT=required');
  // eslint-disable-next-line no-console
  console.warn('[ai-support-redis] SKIPPED: no redis-server binary. The real-Redis limiter checks did not run.');
}
const maybe = BIN ? describe : describe.skip;

jest.setTimeout(120000);

// The per-minute counters are keyed by epoch minute. A test that started in the last seconds of a minute could
// send in one minute and read the key of the next (and its cap could reset in between): start clear of the edge.
const clearOfMinuteEdge = async () => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 15_000) await new Promise((r) => { setTimeout(r, left + 50); });
};

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  srv.on('error', reject);
});
const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => { setTimeout(r, 50); });
  }
  return false;
};

maybe('AI limiter on a real, isolated, local Redis', () => {
  let port; let dir; let server; let client; let admin;
  let app; let User; let Message; let SupportTicket;
  let n = 0;
  const limits = { ...config.aiSupport };
  const ttls = { ...limiter.TTL };

  async function startRedis() {
    server = spawn(BIN, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no', '--dir', dir, '--protected-mode', 'yes'], { stdio: 'ignore' });
    const up = await until(async () => {
      const probe = new IORedis({ host: '127.0.0.1', port, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
      try { await probe.connect(); return (await probe.ping()) === 'PONG'; } catch { return false; } finally { probe.disconnect(); }
    });
    if (!up) throw new Error('local redis-server did not start');
  }

  beforeAll(async () => {
    port = await freePort();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aisup-redis-'));
    await startRedis();
    // Same options as the app's client (config/redis.js), pointed only at the local test server.
    client = new IORedis({ host: '127.0.0.1', port, maxRetriesPerRequest: 3, enableReadyCheck: true });
    admin = new IORedis({ host: '127.0.0.1', port });
    await until(() => client.status === 'ready');
    limiter.deps.client = () => client;
    await startMongo();
    app = require('../src/app')();
    User = require('../src/modules/user/user.model');
    Message = require('../src/modules/ai-support/message.model');
    SupportTicket = require('../src/modules/engagement/support-ticket.model');
  });
  afterAll(async () => {
    client?.disconnect(); admin?.disconnect();
    if (server && server.exitCode === null) server.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
    await stopMongo();
  });
  beforeEach(async () => {
    await clearOfMinuteEdge();
    provider.completeWithFallback.mockReset();
    provider.completeWithFallback.mockResolvedValue({ text: JSON.stringify({ type: 'answer', message: 'ok' }), model: 'mock-model' });
    Object.assign(config.aiSupport, limits, { enabled: true });
    Object.assign(limiter.TTL, ttls);
    if (client.status === 'ready') await admin.flushall();
  });

  const { signAccessToken } = require('../src/modules/auth/token.service');
  async function person() {
    n += 1;
    const u = await User.create({ name: `Real ${n}`, phone: `76${String(n).padStart(8, '0')}` });
    const headers = { Authorization: `Bearer ${signAccessToken({ sub: String(u._id), role: 'user' })}`, 'X-Forwarded-For': `10.8.${Math.floor(n / 250)}.${n % 250}` };
    const c = await request(app).post('/api/ai-support/conversations').set(headers).send({});
    return { u, headers, id: c.body.conversation._id, ctx: { role: 'user', sub: String(u._id) } };
  }
  const say = (p, text = 'how do refunds work?', extra = {}) => request(app).post(`/api/ai-support/conversations/${p.id}/messages`).set(p.headers).send({ text, ...extra });
  const keys = (p, cmid = 'x') => limiter.keysFor(p.ctx, { conversationId: p.id, clientMessageId: cmid, now: Date.now() });
  const count = async (key) => Number(await admin.get(key) || 0);

  test('the real readiness check sees the local server as connected', async () => {
    expect(client.status).toBe('ready');
    expect(limiter.ready()).toBe(true);
    const p = await person();
    expect((await request(app).get('/api/ai-support/status').set(p.headers)).body.enabled).toBe(true);
  });

  test('a successful reservation: one charge per counter, the marker, and the TTLs', async () => {
    const p = await person();
    const r = await say(p, 'hello', { clientMessageId: 'ok-1' });
    expect(r.status).toBe(200);
    expect(r.body.assistantMessage.kind).toBe('answer');
    const k = keys(p, 'ok-1');
    expect(await count(k.minute)).toBe(1);
    expect(await count(k.day)).toBe(1);
    expect(await admin.exists(k.reservation)).toBe(1);
    const [minTtl, dayTtl, resTtl] = await Promise.all([admin.ttl(k.minute), admin.ttl(k.day), admin.ttl(k.reservation)]);
    expect(minTtl).toBeGreaterThan(110); expect(minTtl).toBeLessThanOrEqual(120);
    expect(dayTtl).toBeGreaterThan(2 * 86400 - 10); expect(dayTtl).toBeLessThanOrEqual(2 * 86400);
    expect(resTtl).toBeGreaterThan(86400 - 10); expect(resTtl).toBeLessThanOrEqual(86400);
  });

  test('per-minute cap: 429 AI_RATE_LIMITED, and the refusal increments nothing', async () => {
    config.aiSupport.perMinute = 2;
    const p = await person();
    await say(p, 'a'); await say(p, 'b');
    const r = await say(p, 'c');
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('AI_RATE_LIMITED');
    expect(await count(keys(p).minute)).toBe(2);
    expect(await count(keys(p).day)).toBe(2);
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(2);
  });

  test('per-day cap: 429 AI_DAILY_LIMIT, and the refusal increments nothing', async () => {
    config.aiSupport.dailyLimit = 2;
    const p = await person();
    await say(p, 'a'); await say(p, 'b');
    const r = await say(p, 'c');
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('AI_DAILY_LIMIT');
    expect(await count(keys(p).minute)).toBe(2);
    expect(await count(keys(p).day)).toBe(2);
  });

  test('atomicity: 40 concurrent reservations against a limit of 7 grant exactly 7', async () => {
    config.aiSupport.perMinute = 100;
    config.aiSupport.dailyLimit = 7;
    const p = await person();
    const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => limiter.reserveTurn(p.ctx, { conversationId: p.id, clientMessageId: `c-${i}` })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(7);
    expect(results.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'AI_DAILY_LIMIT')).toBe(true);
    expect(await count(keys(p).day)).toBe(7);
    expect(await count(keys(p).minute)).toBe(7);
  });

  test('the same message id fired 20 times at once is charged exactly once', async () => {
    const p = await person();
    const results = await Promise.all(Array.from({ length: 20 }, () => limiter.reserveTurn(p.ctx, { conversationId: p.id, clientMessageId: 'same' })));
    expect(results.filter((r) => r.outcome === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'reused')).toHaveLength(19);
    expect(await count(keys(p).day)).toBe(1);
  });

  test('duplicate message id through the API: a replay, not a second charge', async () => {
    const p = await person();
    await say(p, 'hello', { clientMessageId: 'dup-1' });
    const again = await say(p, 'hello', { clientMessageId: 'dup-1' });
    expect(again.body.replayed).toBe(true);
    expect(await count(keys(p).day)).toBe(1);
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(1);
  });

  test('a reservation scoped to one conversation is not reused by another', async () => {
    const a = await person();
    const second = await request(app).post('/api/ai-support/conversations').set(a.headers).send({});
    await limiter.reserveTurn(a.ctx, { conversationId: a.id, clientMessageId: 'shared-id' });
    const other = await limiter.reserveTurn(a.ctx, { conversationId: second.body.conversation._id, clientMessageId: 'shared-id' });
    expect(other.outcome).toBe('ok');
    expect(await count(keys(a).day)).toBe(2);
  });

  test('late script response: the 503 comes at the timeout, the script runs afterwards, the retry is not charged again', async () => {
    const p = await person();
    await admin.call('CLIENT', 'PAUSE', '2500', 'WRITE'); // the server holds every script for 2.5 s
    const started = Date.now();
    const first = await say(p, 'hello', { clientMessageId: 'late-1' });
    expect(first.status).toBe(503);
    expect(first.body.code).toBe('AI_LIMITER_UNAVAILABLE');
    expect(Date.now() - started).toBeLessThan(2400); // answered at the 1.5 s timeout, before Redis ran it
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    // The paused script then runs: it charges once and leaves its marker.
    expect(await until(async () => (await admin.exists(keys(p, 'late-1').reservation)) === 1, 5000)).toBe(true);
    expect(await count(keys(p).day)).toBe(1);

    const retry = await say(p, 'hello', { clientMessageId: 'late-1' });
    expect(retry.status).toBe(200);
    expect(retry.body.assistantMessage.kind).toBe('answer');
    expect(await count(keys(p).day)).toBe(1);
    expect(await count(keys(p).minute)).toBe(1);
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(1);
  });

  test('timeout followed by an early retry while Redis is still stalled, then a later retry: charged once', async () => {
    const p = await person();
    await admin.call('CLIENT', 'PAUSE', '3500', 'WRITE');
    expect((await say(p, 'hello', { clientMessageId: 'late-2' })).status).toBe(503);
    expect((await say(p, 'hello', { clientMessageId: 'late-2' })).status).toBe(503); // still stalled
    expect(await until(async () => (await admin.exists(keys(p, 'late-2').reservation)) === 1, 6000)).toBe(true);
    await new Promise((r) => { setTimeout(r, 200); }); // let the queued second script run too
    expect(await count(keys(p).day)).toBe(1); // two scripts ran late; only the first charged
    expect((await say(p, 'hello', { clientMessageId: 'late-2' })).status).toBe(200);
    expect(await count(keys(p).day)).toBe(1);
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(1);
  });

  test('key expiry: counters and the marker really expire, and the retry window ends with the marker', async () => {
    const p = await person();
    limiter.TTL.minute = 1; limiter.TTL.day = 1; limiter.TTL.reservation = 1;
    await limiter.reserveTurn(p.ctx, { conversationId: p.id, clientMessageId: 'exp-1' });
    const k = keys(p, 'exp-1');
    expect(await admin.exists(k.minute, k.day, k.reservation)).toBe(3);
    expect(await until(async () => (await admin.exists(k.minute, k.day, k.reservation)) === 0, 4000)).toBe(true);
    const again = await limiter.reserveTurn(p.ctx, { conversationId: p.id, clientMessageId: 'exp-1' });
    expect(again.outcome).toBe('ok'); // after the marker has gone, the same id is a new reservation
  });

  // Last: stops the server.
  test('Redis stopped during a request: 503 and no model call; escalation still works; recovery once Redis is back', async () => {
    const p = await person();
    await admin.call('CLIENT', 'PAUSE', '5000', 'ALL');
    const inFlight = say(p, 'hello', { clientMessageId: 'down-1' });
    await new Promise((r) => { setTimeout(r, 300); });
    server.kill('SIGKILL');
    await new Promise((r) => { server.once('exit', r); });
    const r = await inFlight;
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('AI_LIMITER_UNAVAILABLE');
    expect(await until(() => client.status !== 'ready', 3000)).toBe(true);

    // While Redis is down: no model call, status off, but the safety reply and a ticket still work.
    const down = await say(p, 'are you there?');
    expect(down.status).toBe(503);
    expect((await request(app).get('/api/ai-support/status').set(p.headers)).body.enabled).toBe(false);
    expect((await say(p, 'I feel unsafe, the pro is threatening me')).body.assistantMessage.kind).toBe('escalation_offer');
    const e = await request(app).post(`/api/ai-support/conversations/${p.id}/escalate`).set(p.headers).send({});
    expect(e.status).toBe(201);
    expect(await SupportTicket.countDocuments({ aiConversationId: p.id })).toBe(1);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    expect(await Message.countDocuments({ conversationId: p.id, clientMessageId: 'down-1' })).toBe(0);

    // Redis comes back (empty: no persistence): the client reconnects and the assistant works again.
    await startRedis();
    expect(await until(() => client.status === 'ready', 15000)).toBe(true);
    const back = await say(p, 'hello again');
    expect(back.status).toBe(200);
  });

  // The platform-wide daily budget (budget.js): the same Lua scripts on a real Redis, whose missing
  // values are false (the in-process double returns a null userdata; the scripts accept both).
  test('budget: a turn through the API holds, then settles at the per-call estimate when no usage is reported; keys expire', async () => {
    const p = await person();
    expect((await say(p, 'hello', { clientMessageId: 'bud-1' })).status).toBe(200);
    const st = await budget.status();
    expect(st).toMatchObject({ usedTokens: config.aiSupport.budget.callTokens, heldTokens: 0, turns: 1, expiredHolds: 0 });
    for (const k of budget.keysFor(st.day)) {
      expect(k).toContain('{aisup-global}');
      const ttl = await admin.ttl(k);
      if (ttl !== -2) { expect(ttl).toBeGreaterThan(3 * 86400 - 10); expect(ttl).toBeLessThanOrEqual(3 * 86400); }
    }
  });

  test('budget atomicity: 40 concurrent holds against room for exactly 7 grant exactly 7', async () => {
    config.aiSupport.budget = { ...limits.budget, dailyTokens: 7 * limits.budget.callTokens, dailyCost: 0 };
    const now = Date.now();
    const res = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => budget.reserve({ conversationId: 'cc', clientMessageId: `c${i}`, now })));
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(7);
    // The room is held by requests in flight, not spent: busy, never "used up".
    expect(res.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'AI_BUDGET_BUSY')).toBe(true);
    const st = await budget.status(budget.utcDay(now));
    expect(st).toMatchObject({ heldTokens: 7 * limits.budget.callTokens, turns: 7, refused: 33, refusedBusy: 33, state: 'busy' });
  });

  test('per-request maxima on real Redis: 30 concurrent requests of 3 turns against room for 4 more grant exactly 4, never past the limit', async () => {
    const call = limits.budget.callTokens;
    const input = 4000; const out = 700; const each = input + out;
    config.aiSupport.budget = { ...limits.budget, dailyTokens: 3 * call + 4 * each, dailyCost: 0 };
    const now = Date.now();
    const holds = await Promise.all([0, 1, 2].map((i) => budget.reserve({ conversationId: 'ex', clientMessageId: `e${i}`, now })));
    const res = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => budget.extend(holds[i % 3], { inputTokens: input, wantOut: out, minOut: out, model: 'm' }, now + i)));
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(4);
    expect(res.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'AI_BUDGET_BUSY')).toBe(true);
    let st = await budget.status(budget.utcDay(now), now + 50);
    expect(st).toMatchObject({ heldTokens: 3 * call + 4 * each, attempts: 4, turns: 3 });
    for (const h of holds) await budget.settle(h, { tokens: 100 }, now + 100);
    st = await budget.status(budget.utcDay(now), now + 150);
    expect(st).toMatchObject({ heldTokens: 0, usedTokens: 300, state: 'open' });
  });

  test('clamping on real Redis: max_tokens shrinks to the room left; settle charges at most the hold and books the rest as overrun', async () => {
    config.aiSupport.budget = { ...limits.budget, dailyTokens: 5000, dailyCost: 0 };
    const now = Date.now();
    const h = await budget.reserve({ conversationId: 'cl', clientMessageId: 'c1', now });
    const r = await budget.extend(h, { inputTokens: 4500, wantOut: 700, minOut: 256, model: 'm', credit: { tokens: h.estimate.tokens, nano: 0 } }, now + 1);
    expect(r.out).toBe(500); // 5000 - 4500
    await expect(budget.extend(h, { inputTokens: 10, wantOut: 700, minOut: 256, model: 'm' }, now + 2)).rejects.toMatchObject({ code: 'AI_BUDGET_BUSY' });
    await budget.settle(h, { tokens: 5000, overTokens: 40 }, now + 3);
    const st = await budget.status(budget.utcDay(now), now + 4);
    expect(st).toMatchObject({ heldTokens: 0, usedTokens: 5040, overrunTokens: 40, state: 'spent' });
  });

  test('account turn given back on real Redis: once, however many releases race; a fresh reservation after it', async () => {
    const p = await person();
    const r = await limiter.reserveTurn(p.ctx, { conversationId: p.id, clientMessageId: 'rel-1' });
    const k = keys(p, 'rel-1');
    expect(await count(k.day)).toBe(1);
    // Ten copies of the same reservation released at once (separate objects, so only Redis can stop a double refund).
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => limiter.releaseTurn({ ...r, released: false })));
    expect(outcomes.filter((o) => o === 'released')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'gone')).toHaveLength(9);
    expect(await count(k.day)).toBe(0);
    expect(await count(k.minute)).toBe(0);
    expect(await admin.exists(k.reservation)).toBe(0);
    expect((await limiter.reserveTurn(p.ctx, { conversationId: p.id, clientMessageId: 'rel-1' })).outcome).toBe('ok');
    expect(await count(k.day)).toBe(1);
  });

  test('budget refused through the API on real Redis: the account turn is given back, no model call', async () => {
    config.aiSupport.budget = { ...limits.budget, dailyTokens: limits.budget.callTokens - 1, dailyCost: 0 };
    const p = await person();
    const r = await say(p, 'hello', { clientMessageId: 'bud-ref' });
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('AI_BUDGET_EXHAUSTED');
    const k = keys(p, 'bud-ref');
    expect(await count(k.day)).toBe(0);
    expect(await admin.exists(k.reservation)).toBe(0);
  });

  test('budget on real Redis: a retried hold is reused, a second settle charges nothing, an expired hold is charged once', async () => {
    const saved = budget.TIMING.holdMs;
    try {
      const now = Date.now();
      const h = await budget.reserve({ conversationId: 'rr', clientMessageId: 'r1', now });
      expect((await budget.reserve({ conversationId: 'rr', clientMessageId: 'r1', now })).outcome).toBe('reused');
      expect((await budget.settle(h, { tokens: 321 }, now + 1)).outcome).toBe('ok');
      expect((await budget.settle(h, { tokens: 321 }, now + 2)).outcome).toBe('gone');
      budget.TIMING.holdMs = 1000;
      const lost = await budget.reserve({ conversationId: 'rr', clientMessageId: 'r2', now });
      await budget.reserve({ conversationId: 'rr', clientMessageId: 'r3', now: now + 5000 });
      const st = await budget.status(budget.utcDay(now));
      expect(st).toMatchObject({ usedTokens: 321 + lost.estimate.tokens, expiredHolds: 1 });
      expect((await budget.settle(lost, { tokens: 5 }, now + 6000)).outcome).toBe('gone');
    } finally { budget.TIMING.holdMs = saved; }
  });
});
