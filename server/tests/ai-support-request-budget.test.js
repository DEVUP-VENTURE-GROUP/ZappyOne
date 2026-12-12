// Release blocker 3: the platform budget holds each provider request's real maximum. Through the real app,
// the real orchestrator and the REAL provider fallback loop, with global fetch MOCKED (no request leaves
// the process, no real key is used) and the knowledge base mocked so the system instructions can be made
// large. Every assertion is checked against the request body that would have been sent.
const passages = { list: [] };
jest.mock('../src/modules/ai-support/knowledge', () => ({ retrieve: async () => passages.list }));
// Tool results can be replaced per test (the orchestrator takes runTool when it loads, so a spy would not reach it).
const toolResult = { fn: null };
jest.mock('../src/modules/ai-support/tools', () => {
  const actual = jest.requireActual('../src/modules/ai-support/tools');
  return { ...actual, runTool: (...args) => (toolResult.fn ? toolResult.fn(...args) : actual.runTool(...args)) };
});

const request = require('supertest');
const { startMongo, stopMongo } = require('./helpers');
const config = require('../src/config');
const breaker = require('../src/core/resilience/breaker');
const { BREAKER_KEY } = require('../src/modules/ai-support/orchestrator');
const { inputBound } = require('../src/modules/ai-support/request-bound');

jest.setTimeout(120000);
const realFetch = global.fetch;
const saved = { ...config.aiSupport, budget: { ...config.aiSupport.budget } };
const savedKey = config.ai.apiKey;
let app; let User; let Usage; let Message; let Conversation; let budget; let limiter;
let n = 0;
let bodies = [];

beforeAll(async () => {
  await startMongo();
  app = require('../src/app')();
  User = require('../src/modules/user/user.model');
  Usage = require('../src/modules/ai-support/usage.model');
  Message = require('../src/modules/ai-support/message.model');
  Conversation = require('../src/modules/ai-support/conversation.model');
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
  jest.restoreAllMocks();
  bodies = [];
  passages.list = [];
  toolResult.fn = null;
  breaker.reset(BREAKER_KEY);
  config.ai.apiKey = 'test-key-not-real';
  Object.assign(config.aiSupport, {
    ...saved, enabled: true, models: ['m/one', 'm/two'], turnBudgetMs: 18000, maxTokens: 700, maxAttemptsPerTurn: 0, pricing: '', modelLimits: '',
    budget: { dailyTokens: 5_000_000, dailyCost: 0, warnPct: 80, callTokens: 3000, minOutputTokens: 256 },
  });
  config.env = 'test';
  limiter.deps.isReady = () => true;
  require('../src/modules/ai-support/alerts').reset();
  await require('../src/config/redis').redis.flushall();
  await Usage.deleteMany({});
});

const reply = (content, usage = { prompt_tokens: 100, completion_tokens: 20 }) => ({ status: 200, ok: true, json: async () => ({ model: 'm', choices: [{ message: { content } }], usage }) });
const answer = (message, usage) => reply(JSON.stringify({ type: 'answer', message }), usage);
const tool = (name, args = {}) => reply(JSON.stringify({ type: 'tool', tool: name, args }), { prompt_tokens: 90, completion_tokens: 10 });
const fail = (code) => ({ status: code, ok: false, json: async () => ({ error: { message: 'x' } }) });
function upstream(...answers) {
  global.fetch = jest.fn(async (url, init) => {
    expect(String(url)).toMatch(/^https:\/\/openrouter\.ai\//);
    bodies.push(JSON.parse(init.body));
    const next = answers.shift();
    if (!next) throw new Error('more provider requests than the test allowed');
    return typeof next === 'function' ? next(JSON.parse(init.body)) : next;
  });
}
const heldFor = (b) => inputBound(b.messages, { json: Boolean(b.response_format) }) + b.max_tokens;
const rows = () => Usage.find({}).sort({ createdAt: 1, _id: 1 }).lean();
const today = () => budget.status(budget.utcDay(Date.now()));

const { signAccessToken } = require('../src/modules/auth/token.service');
async function person() {
  n += 1;
  const u = await User.create({ name: `Budget ${n}`, phone: `77${String(n).padStart(8, '0')}` });
  const headers = { Authorization: `Bearer ${signAccessToken({ sub: String(u._id), role: 'user' })}`, 'X-Forwarded-For': `10.8.${Math.floor(n / 250)}.${n % 250}` };
  const c = await request(app).post('/api/ai-support/conversations').set(headers).send({});
  return { headers, id: c.body.conversation._id, ctx: { role: 'user', sub: String(u._id) } };
}
const say = (p, text, cmid) => request(app).post(`/api/ai-support/conversations/${p.id}/messages`).set(p.headers).send({ text, clientMessageId: cmid });

/** Every request held exactly the bound of what it sent, and was charged no more than that. */
async function everyRequestCovered() {
  const r = await rows();
  expect(r).toHaveLength(bodies.length);
  r.forEach((row, i) => {
    expect(row.reservedTokens).toBe(heldFor(bodies[i]));
    expect(row.chargedTokens).toBeLessThanOrEqual(row.reservedTokens);
  });
  return r;
}

async function longHistory(p, count, chars) {
  const c = await Conversation.findById(p.id).lean();
  const t0 = Date.now() - count * 1000;
  await Message.insertMany(Array.from({ length: count }, (_, i) => ({
    conversationId: c._id, owner: c.owner, role: i % 2 ? 'assistant' : 'user', kind: i % 2 ? 'answer' : 'text',
    text: `${i}:${'h'.repeat(chars)}`, createdAt: new Date(t0 + i * 1000), turn: i % 2 ? undefined : { state: 'completed' },
  })));
  await Conversation.updateOne({ _id: c._id }, { $set: { messageCount: count } });
}

describe('the hold covers the request actually sent', () => {
  test('a long conversation history: every byte of the history sent is held', async () => {
    const p = await person();
    await longHistory(p, 12, 3800);
    upstream(answer('Here you go.'));
    expect((await say(p, 'and the refund?', 'h-1')).status).toBe(200);
    const historySent = bodies[0].messages.filter((m) => /h{100}/.test(m.content));
    expect(historySent.length).toBe(10); // HISTORY_LIMIT
    const [row] = await everyRequestCovered();
    expect(row.reservedTokens).toBeGreaterThan(10 * 3800);
  });

  test('large system instructions (knowledge passages): held in full', async () => {
    passages.list = Array.from({ length: 4 }, (_, i) => ({ id: `kb${i}`, title: `Policy ${i}`, text: 'p'.repeat(6000) }));
    const p = await person();
    upstream(answer('From the policy.'));
    await say(p, 'what is the policy?', 'h-2');
    expect(bodies[0].messages[0].content.length).toBeGreaterThan(24_000);
    const [row] = await everyRequestCovered();
    expect(row.reservedTokens).toBeGreaterThan(24_000 + 700);
  });

  test('a large tool result is capped before it is sent, and the next request holds what it carries', async () => {
    toolResult.fn = async () => ({ ok: true, result: { bookings: Array.from({ length: 500 }, (_, i) => ({ reference: `ZR${i}`, note: 'x'.repeat(200) })) } });
    const p = await person();
    upstream(tool('list_my_bookings'), answer('You have many bookings.'));
    await say(p, 'list my bookings', 'h-3');
    expect(bodies).toHaveLength(2);
    const result = bodies[1].messages.at(-1).content;
    const payload = result.slice(result.indexOf('\n') + 1, result.indexOf('\n</tool_result>'));
    expect(payload.length).toBeLessThanOrEqual(require('../src/modules/ai-support/prompt').TOOL_RESULT_MAX_CHARS);
    expect(result).toMatch(/"truncated":true/);
    await everyRequestCovered();
  });

  test('multiple tool rounds: one hold per request, each growing with what it carries; the turn settles what was used', async () => {
    toolResult.fn = async () => ({ ok: true, result: { items: ['a', 'b'] } });
    const p = await person();
    upstream(tool('list_my_tickets'), tool('list_my_bookings'), answer('Done.'));
    await say(p, 'tickets and bookings', 'h-4');
    expect(bodies).toHaveLength(3);
    const r = await everyRequestCovered();
    expect(r[1].reservedTokens).toBeGreaterThan(r[0].reservedTokens);
    expect(r[2].reservedTokens).toBeGreaterThan(r[1].reservedTokens);
    expect(await today()).toMatchObject({ heldTokens: 0, attempts: 3, usedTokens: 100 + 100 + 120 });
  });

  test('max_tokens is enforced: sent as configured when it fits, clamped to the room left when it does not', async () => {
    const probe = await person();
    upstream(answer('probe'));
    await say(probe, 'how do refunds work?', 'h-5a');
    expect(bodies[0].max_tokens).toBe(700);
    const input = heldFor(bodies[0]) - 700;
    await require('../src/config/redis').redis.flushall();
    await Usage.deleteMany({});
    bodies = [];
    config.aiSupport.budget.dailyTokens = input + 450; // room for 450 output tokens only
    const p = await person();
    upstream(answer('Clamped.'));
    const r = await say(p, 'how do refunds work?', 'h-5b');
    expect(r.body.assistantMessage.text).toBe('Clamped.');
    expect(bodies[0].max_tokens).toBe(450);
    await everyRequestCovered();
  });

  test('a configured model output cap is never exceeded', async () => {
    config.aiSupport.modelLimits = JSON.stringify({ 'm/one': { maxOutputTokens: 300 } });
    const p = await person();
    upstream(answer('Short.'));
    await say(p, 'hello', 'h-6');
    expect(bodies[0].max_tokens).toBe(300);
  });

  test('budget too small for the request: refused before anything is sent; the person\'s turn is given back', async () => {
    config.aiSupport.budget.dailyTokens = 3100; // the 3000 admission fits; the real request (a ~3000-byte system prompt + the minimum answer) does not
    upstream();
    const p = await person();
    const r = await say(p, 'hello', 'h-7');
    expect(r.status).toBe(200);
    expect(r.body.assistantMessage).toMatchObject({ kind: 'unavailable' });
    expect(bodies).toHaveLength(0);
    expect(await today()).toMatchObject({ heldTokens: 0, usedTokens: 0, attempts: 0 });
    const day = Number(await require('../src/config/redis').redis.get(limiter.keysFor(p.ctx, { conversationId: p.id, clientMessageId: 'h-7', now: Date.now() }).day) || 0);
    expect(day).toBe(0);
  });

  test('history is dropped, never the question, when only a request without it fits', async () => {
    const p = await person();
    await longHistory(p, 10, 3800);
    upstream(answer('probe'));
    await say(p, 'refund status?', 'h-8a');
    const full = heldFor(bodies[0]);
    const lean = inputBound([bodies[0].messages[0], bodies[0].messages.at(-1)], { json: true }) + 700;
    await require('../src/config/redis').redis.flushall();
    await Usage.deleteMany({});
    bodies = [];
    config.aiSupport.budget.dailyTokens = Math.floor((full + lean) / 2);
    upstream(answer('Without the history.'));
    const r = await say(p, 'refund status?', 'h-8b');
    expect(r.body.assistantMessage.text).toBe('Without the history.');
    expect(bodies[0].messages).toHaveLength(2); // the system instructions and the question
    expect(bodies[0].messages.at(-1).content).toMatch(/refund status\?/);
    await everyRequestCovered();
  });
});

describe('settlement and fallbacks', () => {
  test('usage that approaches the hold is charged exactly; usage beyond it is charged at the hold and booked as an overrun', async () => {
    const p = await person();
    upstream((b) => answer('Close to the limit.', { prompt_tokens: heldFor(b) - b.max_tokens - 5, completion_tokens: b.max_tokens }));
    await say(p, 'hello', 's-1');
    let [row] = await everyRequestCovered();
    expect(row).toMatchObject({ chargedTokens: row.reservedTokens - 5, overrunTokens: 0 });
    bodies = [];
    await Usage.deleteMany({});
    upstream((b) => answer('Past it.', { prompt_tokens: heldFor(b), completion_tokens: 250 }));
    await say(p, 'hello again', 's-2');
    [row] = await everyRequestCovered();
    expect(row).toMatchObject({ chargedTokens: row.reservedTokens, overrunTokens: 250 });
    const st = await today();
    expect(st.overrunTokens).toBe(250);
    expect(st.heldTokens).toBe(0);
  });

  test('a fallback after a failure is held again on its own; the failed request is released and charged nothing', async () => {
    const p = await person();
    upstream(fail(429), answer('From the second model.'));
    const r = await say(p, 'hello', 's-3');
    expect(r.body.assistantMessage.text).toBe('From the second model.');
    expect(bodies.map((b) => b.model)).toEqual(['m/one', 'm/two']);
    const rs = await everyRequestCovered();
    expect(rs[0]).toMatchObject({ outcome: 'RATE_LIMITED', chargedTokens: 0 });
    expect(await today()).toMatchObject({ heldTokens: 0, attempts: 2, usedTokens: 120 });
  });

  test('concurrent turns from many people never hold past the limit, and every request that went out was held', async () => {
    const probe = await person();
    upstream(answer('probe'));
    await say(probe, 'hello', 'c-0');
    const R = heldFor(bodies[0]);
    await require('../src/config/redis').redis.flushall();
    await Usage.deleteMany({});
    bodies = [];
    config.aiSupport.budget.dailyTokens = 3 * R + 100; // three requests fit at once
    let open = [];
    global.fetch = jest.fn(async (url, init) => {
      bodies.push(JSON.parse(init.body));
      await new Promise((res) => { open.push(res); });
      return answer('ok');
    });
    const people = await Promise.all(Array.from({ length: 6 }, () => person()));
    const sends = people.map((p, i) => say(p, 'hello', `c-${i + 1}`).then((r) => r));
    for (let i = 0; i < 50 && bodies.length < 3; i += 1) await new Promise((res) => setTimeout(res, 20));
    expect((await today()).heldTokens).toBeLessThanOrEqual(3 * R + 100);
    const flushOpen = () => { const o = open; open = []; o.forEach((f) => f()); };
    const timer = setInterval(flushOpen, 10);
    const results = await Promise.all(sends);
    clearInterval(timer);
    flushOpen();
    expect(results.every((r) => r.status === 200 || r.status === 429)).toBe(true);
    expect(bodies.length).toBeLessThanOrEqual(6);
    await everyRequestCovered();
    expect((await today()).heldTokens).toBe(0);
  });

  test('the store fails between two requests of a turn: the second is not sent and nothing is held for it', async () => {
    const p = await person();
    upstream(fail(503), answer('never sent'));
    const first = global.fetch;
    global.fetch = jest.fn(async (...args) => { const res = await first(...args); limiter.deps.isReady = () => false; return res; });
    const r = await say(p, 'hello', 's-4');
    limiter.deps.isReady = () => true;
    expect(bodies).toHaveLength(1);
    expect(r.body.assistantMessage).toMatchObject({ kind: 'unavailable', retryable: true });
  });
});

