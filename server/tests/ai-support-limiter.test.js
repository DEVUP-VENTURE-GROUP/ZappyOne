// AI generation limits (ai-support/limiter.js) through the real app and database, with the AI MODEL MOCKED.
// Redis here is the in-process ioredis-mock, which runs the reservation's Lua script; the same behaviour
// is proven against a real local redis-server in ai-support-redis.integration.test.js.
// The limiter FAILS CLOSED: Redis down, failing or slow → 503 AI_LIMITER_UNAVAILABLE and no model call.
// Also: refusals count nothing, retries are charged once (even after a timeout), the lock is always
// released, and raising a ticket or a safety reply never depends on Redis.
jest.mock('../src/modules/ai/provider', () => {
  const actual = jest.requireActual('../src/modules/ai/provider');
  return { ...actual, getProvider: () => ({ name: 'mock', enabled: () => true }), completeWithFallback: jest.fn() };
});

const request = require('supertest');
const { startMongo, stopMongo } = require('./helpers');
const provider = require('../src/modules/ai/provider');
const config = require('../src/config');
const { redis } = require('../src/config/redis');
const limiter = require('../src/modules/ai-support/limiter');
// Whether the AI limiter sees Redis as connected (the shared mock has no connection state of its own).
let connected = true;
limiter.deps.isReady = () => connected;

jest.setTimeout(120000);

// The per-minute counters are keyed by epoch minute. A test that started in the last seconds of a minute could
// send in one minute and read the key of the next (and its cap could reset in between): start clear of the edge.
const clearOfMinuteEdge = async () => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 15_000) await new Promise((r) => { setTimeout(r, left + 50); });
};
let app; let User; let Conversation; let Message; let SupportTicket;
let n = 0;
const limits = { ...config.aiSupport };

beforeAll(async () => {
  redis.defineCommand('aisupReserve', { numberOfKeys: 3, lua: limiter.SCRIPT });
  await startMongo();
  app = require('../src/app')();
  User = require('../src/modules/user/user.model');
  Conversation = require('../src/modules/ai-support/conversation.model');
  Message = require('../src/modules/ai-support/message.model');
  SupportTicket = require('../src/modules/engagement/support-ticket.model');
});
afterAll(stopMongo);
beforeEach(async () => {
  await clearOfMinuteEdge();
  jest.restoreAllMocks();
  provider.completeWithFallback.mockReset();
  provider.completeWithFallback.mockResolvedValue({ text: JSON.stringify({ type: 'answer', message: 'ok' }), model: 'mock-model' });
  Object.assign(config.aiSupport, limits, { enabled: true });
  connected = true;
  await redis.flushall();
});

const { signAccessToken } = require('../src/modules/auth/token.service');
async function person() {
  n += 1;
  const u = await User.create({ name: `Limit ${n}`, phone: `75${String(n).padStart(8, '0')}` });
  const headers = { Authorization: `Bearer ${signAccessToken({ sub: String(u._id), role: 'user' })}`, 'X-Forwarded-For': `10.7.${Math.floor(n / 250)}.${n % 250}` };
  const c = await request(app).post('/api/ai-support/conversations').set(headers).send({});
  return { u, headers, id: c.body.conversation._id };
}
const say = (p, text = 'how do refunds work?', extra = {}) => request(app).post(`/api/ai-support/conversations/${p.id}/messages`).set(p.headers).send({ text, ...extra });
const keys = (p, cmid = 'x') => limiter.keysFor({ role: 'user', sub: String(p.u._id) }, { conversationId: p.id, clientMessageId: cmid, now: Date.now() });
const dayKey = (p) => keys(p).day;
const minuteKey = (p) => keys(p).minute;
const dayCount = async (p) => Number(await redis.get(dayKey(p)) || 0);
const minuteCount = async (p) => Number(await redis.get(minuteKey(p)) || 0);
const lockFree = async (p) => (await Conversation.findById(p.id).lean()).busyUntil === null;
const failingScript = (impl) => jest.spyOn(redis, 'aisupReserve').mockImplementation(impl);

describe('fails closed', () => {
  test('Redis not connected: 503 AI_LIMITER_UNAVAILABLE, no model call, nothing saved, lock released', async () => {
    const p = await person();
    connected = false;
    const r = await say(p);
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('AI_LIMITER_UNAVAILABLE');
    expect(r.body.error).toMatch(/raise a ticket/i);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    expect(await Message.countDocuments({ conversationId: p.id })).toBe(0);
    expect(await lockFree(p)).toBe(true);
    expect((await request(app).get('/api/ai-support/status').set(p.headers)).body.enabled).toBe(false);
  });

  test.each([
    ['the command throws', () => Promise.reject(new Error('READONLY'))],
    ['the script errors (e.g. NOSCRIPT, OOM)', () => Promise.reject(new Error('ERR Error running script'))],
    ['no reply', () => Promise.resolve(null)],
    ['a malformed reply', () => Promise.resolve(['ok'])],
    ['an unknown outcome', () => Promise.resolve(['maybe', 1, 1])],
    ['counters that are not numbers', () => Promise.resolve(['ok', 'x', 1])],
  ])('Redis command failure (%s): 503 and no model call', async (_name, impl) => {
    const p = await person();
    failingScript(impl);
    const r = await say(p);
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('AI_LIMITER_UNAVAILABLE');
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    expect(await lockFree(p)).toBe(true);
  });

  test('a Redis that never answers times out to 503 instead of hanging', async () => {
    const p = await person();
    failingScript(() => new Promise(() => {}));
    const started = Date.now();
    const r = await say(p);
    expect(r.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
  });

  test('with Redis down, raising a ticket and the safety reply still work, and cost nothing', async () => {
    const p = await person();
    connected = false;
    const safety = await say(p, 'I feel unsafe, the pro is threatening me');
    expect(safety.status).toBe(200);
    expect(safety.body.assistantMessage.kind).toBe('escalation_offer');
    const e = await request(app).post(`/api/ai-support/conversations/${p.id}/escalate`).set(p.headers).send({});
    expect(e.status).toBe(201);
    expect(await SupportTicket.countDocuments({ aiConversationId: p.id })).toBe(1);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
  });
  test('a corrupted counter makes the script refuse: 503, never a free pass', async () => {
    const p = await person();
    await redis.set(dayKey(p), 'not-a-number');
    const r = await say(p);
    expect(r.status).toBe(503);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
  });
});

describe('caps', () => {
  test('each model turn counts once, with expiring counters and a reservation marker', async () => {
    const p = await person();
    expect((await say(p)).status).toBe(200);
    expect(await dayCount(p)).toBe(1);
    expect(Number(await redis.get(minuteKey(p)))).toBe(1);
    const dayTtl = await redis.ttl(dayKey(p));
    const minTtl = await redis.ttl(minuteKey(p));
    expect(dayTtl).toBeGreaterThan(86400);
    expect(dayTtl).toBeLessThanOrEqual(2 * 86400);
    expect(minTtl).toBeGreaterThan(60);
    expect(minTtl).toBeLessThanOrEqual(120);
  });

  test('a turn sent with an id leaves a reservation marker that expires within a day', async () => {
    const p = await person();
    expect((await say(p, 'hello', { clientMessageId: 'mark-1' })).status).toBe(200);
    const ttl = await redis.ttl(keys(p, 'mark-1').reservation);
    expect(ttl).toBeGreaterThan(86000);
    expect(ttl).toBeLessThanOrEqual(86400);
  });

  test('daily cap reached: 429 AI_DAILY_LIMIT, no model call, nothing saved', async () => {
    config.aiSupport.dailyLimit = 2;
    const p = await person();
    expect((await say(p, 'one')).status).toBe(200);
    expect((await say(p, 'two')).status).toBe(200);
    const r = await say(p, 'three');
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('AI_DAILY_LIMIT');
    expect(await dayCount(p)).toBe(2); // a refusal increments nothing
    expect(await minuteCount(p)).toBe(2);
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(2);
    expect(await Message.countDocuments({ conversationId: p.id, role: 'user' })).toBe(2);
    expect(await lockFree(p)).toBe(true);
  });

  test('per-minute cap reached: 429 AI_RATE_LIMITED with a retry time, and the daily allowance is untouched', async () => {
    config.aiSupport.perMinute = 2;
    const p = await person();
    await say(p, 'a'); await say(p, 'b');
    const r = await say(p, 'c');
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('AI_RATE_LIMITED');
    expect(r.body.retryAfterMs).toBeGreaterThan(0);
    expect(r.body.retryAfterMs).toBeLessThanOrEqual(60000);
    expect(await dayCount(p)).toBe(2);
    expect(await minuteCount(p)).toBe(2); // a refusal increments nothing
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(2);
    expect(await lockFree(p)).toBe(true);
  });

  test('a refused message can go through once the window allows, and is charged then', async () => {
    config.aiSupport.perMinute = 1;
    const p = await person();
    await say(p, 'a');
    expect((await say(p, 'b', { clientMessageId: 'wait-1' })).status).toBe(429);
    config.aiSupport.perMinute = 5;
    expect((await say(p, 'b', { clientMessageId: 'wait-1' })).status).toBe(200);
    expect(await minuteCount(p)).toBe(2);
  });

  test('limits are per account: one person at the cap does not block another', async () => {
    config.aiSupport.dailyLimit = 1;
    const a = await person(); const b = await person();
    await say(a, 'x');
    expect((await say(a, 'y')).status).toBe(429);
    expect((await say(b, 'z')).status).toBe(200);
  });
});

describe('what costs nothing', () => {
  test('a duplicate retry (same clientMessageId) is not a new model turn', async () => {
    const p = await person();
    await say(p, 'hello', { clientMessageId: 'retry-1' });
    const again = await say(p, 'hello', { clientMessageId: 'retry-1' });
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(await dayCount(p)).toBe(1);
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(1);
  });

  test('a retry of a message refused by the limiter can go through later, once', async () => {
    const p = await person();
    connected = false;
    expect((await say(p, 'hello', { clientMessageId: 'later-1' })).status).toBe(503);
    connected = true;
    const ok = await say(p, 'hello', { clientMessageId: 'later-1' });
    expect(ok.status).toBe(200);
    expect(ok.body.replayed).toBeUndefined();
    expect(await Message.countDocuments({ conversationId: p.id, role: 'user' })).toBe(1);
    expect(await dayCount(p)).toBe(1); // nothing was sent to Redis the first time
  });

  test('concurrent sends: one is answered, the other is told the assistant is busy and costs nothing', async () => {
    const p = await person();
    provider.completeWithFallback.mockImplementation(async () => {
      await new Promise((r) => { setTimeout(r, 200); });
      return { text: JSON.stringify({ type: 'answer', message: 'slow answer' }), model: 'mock-model' };
    });
    const [a, b] = await Promise.all([say(p, 'first'), say(p, 'second')]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a, b].find((r) => r.status === 409).body.code).toBe('ASSISTANT_BUSY');
    expect(await dayCount(p)).toBe(1);
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(1);
    expect(await lockFree(p)).toBe(true);
  });

  test('a handed-over conversation and a switched-off assistant never count', async () => {
    const p = await person();
    config.aiSupport.enabled = false;
    expect((await say(p, 'anyone?')).body.assistantMessage.kind).toBe('unavailable');
    config.aiSupport.enabled = true;
    await request(app).post(`/api/ai-support/conversations/${p.id}/escalate`).set(p.headers).send({ category: 'other' });
    await Conversation.updateOne({ _id: p.id }, { $set: { 'handoff.state': 'human_active' } });
    expect((await say(p, 'for the team')).body.assistantMessage.kind).toBe('notice');
    expect(await dayCount(p)).toBe(0);
  });
});

// The 1.5 s timeout races the Redis command but cannot cancel it. These tests hold a real MULTI
// until after the 503 has been sent, then let it land, to show exactly what a late write costs.
// Documented as a known limitation in docs/ai-support-assistant.md (Generation limits).
// The 1.5 s timeout races the Redis call but cannot cancel it. These tests hold the real script
// until after the 503 has been sent, then let it run, in either order relative to the retry.
describe('a reservation that lands after the timeout is never charged twice', () => {
  function holdScript() {
    const real = redis.aisupReserve.bind(redis);
    let release; const gate = new Promise((r) => { release = r; });
    let landed;
    jest.spyOn(redis, 'aisupReserve').mockImplementationOnce((...args) => {
      landed = gate.then(() => real(...args));
      return landed;
    });
    return () => { release(); return landed; };
  }

  test('late script, then the retry: the retry reuses the reservation', async () => {
    const p = await person();
    const release = holdScript();
    const first = await say(p, 'hello', { clientMessageId: 'late-1' });
    expect(first.status).toBe(503);
    expect(first.body.code).toBe('AI_LIMITER_UNAVAILABLE');
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    expect(await dayCount(p)).toBe(0); // still "in flight"
    expect((await release()).slice(0, 3)).toEqual(['ok', 1, 1]); // the late script charged once and left its marker

    const retry = await say(p, 'hello', { clientMessageId: 'late-1' });
    expect(retry.status).toBe(200);
    expect(retry.body.replayed).toBeUndefined();
    expect(await dayCount(p)).toBe(1);
    expect(await minuteCount(p)).toBe(1);
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(1);
    expect(await Message.countDocuments({ conversationId: p.id, role: 'user' })).toBe(1);
  });

  test('retry first, then the late script: the late one finds the marker and charges nothing', async () => {
    const p = await person();
    const release = holdScript();
    expect((await say(p, 'hello', { clientMessageId: 'late-2' })).status).toBe(503);
    expect((await say(p, 'hello', { clientMessageId: 'late-2' })).status).toBe(200);
    expect((await release()).slice(0, 3)).toEqual(['reused', 1, 1]);
    expect(await dayCount(p)).toBe(1);
    expect(await minuteCount(p)).toBe(1);
  });

  test('a different message is a different reservation', async () => {
    const p = await person();
    await say(p, 'one', { clientMessageId: 'm-1' });
    await say(p, 'two', { clientMessageId: 'm-2' });
    expect(await dayCount(p)).toBe(2);
  });
});

describe('the lock is released on every path', () => {
  test('after an unexpected failure while answering, the next message goes through', async () => {
    const p = await person();
    provider.completeWithFallback.mockImplementationOnce(async () => { throw new TypeError('kaboom'); });
    const first = await say(p, 'one');
    expect(first.status).toBe(200); // the orchestrator turns any model failure into a calm "try again"
    expect(first.body.assistantMessage.kind).toBe('unavailable');
    expect(await lockFree(p)).toBe(true);
    // It failed before any request reached the provider, so the person's turn is given back (limiter.releaseTurn).
    expect(await dayCount(p)).toBe(0);
    jest.spyOn(Message, 'create').mockRejectedValueOnce(new Error('db down'));
    expect((await say(p, 'two', { clientMessageId: 'db-1' })).status).toBe(500);
    expect(await lockFree(p)).toBe(true);
    // Likewise the turn reserved before the save failed...
    expect(await dayCount(p)).toBe(0);
    const retry = await say(p, 'two', { clientMessageId: 'db-1' });
    expect(retry.status).toBe(200);
    expect(await dayCount(p)).toBe(1); // ...and the retry, which does reach it, is charged once
    expect((await say(p, 'three')).status).toBe(200);
  });

  test('a stale lock from a crashed request expires; a live one is never released by someone else', async () => {
    const p = await person();
    await Conversation.updateOne({ _id: p.id }, { $set: { busyUntil: new Date(Date.now() - 1000) } });
    expect((await say(p, 'after a crash')).status).toBe(200);
    const live = new Date(Date.now() + 20000);
    await Conversation.updateOne({ _id: p.id }, { $set: { busyUntil: live } });
    expect((await say(p, 'while busy')).status).toBe(409);
    expect((await Conversation.findById(p.id).lean()).busyUntil.getTime()).toBe(live.getTime());
  });
});
