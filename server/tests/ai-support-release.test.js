// CP1 release readiness, through the real app and database with the AI MODEL MOCKED
// (ai/provider completeWithFallback): no request reaches OpenRouter.
//   - team replies: while a team member has taken over, their ticket replies show in the chat
//   - the platform-wide daily budget, enforced on every model turn, failing closed
//   - usage accounting and the admin usage view
jest.mock('../src/modules/ai/provider', () => {
  const actual = jest.requireActual('../src/modules/ai/provider');
  return { ...actual, getProvider: () => ({ name: 'mock', enabled: () => true }), completeWithFallback: jest.fn() };
});

const mongoose = require('mongoose');
const request = require('supertest');
const { startMongo, stopMongo, adminToken } = require('./helpers');
const provider = require('../src/modules/ai/provider');
const config = require('../src/config');

jest.setTimeout(180000);
let app; let User; let SupportTicket; let Conversation; let Message; let Usage; let OpsAlert;
let n = 0;
let sent = [];
const savedSupport = { ...config.aiSupport, budget: { ...config.aiSupport.budget } };

beforeAll(async () => {
  await startMongo();
  app = require('../src/app')();
  User = require('../src/modules/user/user.model');
  SupportTicket = require('../src/modules/engagement/support-ticket.model');
  Conversation = require('../src/modules/ai-support/conversation.model');
  Message = require('../src/modules/ai-support/message.model');
  Usage = require('../src/modules/ai-support/usage.model');
  OpsAlert = require('../src/modules/admin/ops-alerts').OpsAlert;
  await Message.syncIndexes();
});
afterAll(async () => { Object.assign(config.aiSupport, savedSupport); await stopMongo(); });
beforeEach(async () => {
  sent = [];
  provider.completeWithFallback.mockReset();
  Object.assign(config.aiSupport, { ...savedSupport, enabled: true, budget: { ...savedSupport.budget, dailyTokens: 2_000_000, dailyCost: 0 }, pricing: '' });
  config.env = 'test';
  require('../src/modules/ai-support/limiter').deps.isReady = () => true;
  require('../src/modules/ai-support/alerts').reset();
  await require('../src/config/redis').redis.flushall();
  await Usage.deleteMany({});
});

const { signAccessToken } = require('../src/modules/auth/token.service');
const auth = (id, role = 'user') => ({ Authorization: `Bearer ${signAccessToken({ sub: String(id), role })}`, 'X-Forwarded-For': `10.8.${Math.floor(n / 250)}.${(n++) % 250}` });
const customer = async () => { n += 1; return User.create({ name: `Meera Iyer ${n}`, phone: `75${String(n).padStart(8, '0')}` }); };
const admin = async (role = 'support') => {
  const tok = await adminToken(role);
  return { headers: { Authorization: `Bearer ${tok}` }, id: require('jsonwebtoken').decode(tok).sub };
};

/** The model answers with these replies in order; { usage } on a reply is returned as the provider's token counts. */
function model(...replies) {
  provider.completeWithFallback.mockImplementation(async (opts) => {
    sent.push(JSON.parse(JSON.stringify(opts.messages)));
    const next = replies.shift();
    if (next === undefined) throw new Error('model called more often than the test expected');
    if (next instanceof Error) throw next;
    const { usage, ...body } = next;
    return { text: JSON.stringify(body), model: 'mock-model', provider: 'openrouter', usage: usage || null };
  });
}
const allSent = () => JSON.stringify(sent);

async function startChat(headers) {
  const r = await request(app).post('/api/ai-support/conversations').set(headers).send({});
  expect(r.status).toBe(201);
  return r.body.conversation._id;
}
const say = (headers, id, text, extra = {}) => request(app).post(`/api/ai-support/conversations/${id}/messages`).set(headers).send({ text, ...extra });
const view = (headers, id) => request(app).get(`/api/ai-support/conversations/${id}`).set(headers);
const takeover = (ticketId, headers) => request(app).post(`/api/test-admin/support/ai/tickets/${ticketId}/takeover`).set(headers).send({});
const release = (ticketId, headers) => request(app).post(`/api/test-admin/support/ai/tickets/${ticketId}/release`).set(headers).send({});
const reply = (ticketId, headers, text, status) => request(app).post(`/api/test-admin/support/${ticketId}/reply`).set(headers).send({ text, ...(status ? { status } : {}) });

async function escalated() {
  const c = await customer(); const h = auth(c._id);
  const id = await startChat(h);
  const e = await request(app).post(`/api/ai-support/conversations/${id}/escalate`).set(h).send({ category: 'order' });
  expect(e.status).toBe(201);
  return { c, h, id, ticketId: e.body.ticket.id };
}
const teamIn = (body) => body.messages.filter((m) => m.role === 'team');

describe('team replies show in the chat while a team member has taken over', () => {
  test('the reply appears as the team, not the AI, in time order; the model is never called', async () => {
    const { h, id, ticketId } = await escalated();
    const a = await admin();
    expect((await takeover(ticketId, a.headers)).status).toBe(200);
    model(); // any model call throws
    await say(h, id, 'Is my technician coming today?', { clientMessageId: 'tr-1' });
    expect((await reply(ticketId, a.headers, 'Yes, Ravi is on his way and will reach by 4 pm.')).status).toBe(200);
    const v = await view(h, id);
    const team = teamIn(v.body);
    expect(team).toHaveLength(1);
    expect(team[0]).toMatchObject({ role: 'team', kind: 'team_reply', text: 'Yes, Ravi is on his way and will reach by 4 pm.' });
    // The person's view does not carry the admin's id; the team's view does.
    expect(team[0]).not.toHaveProperty('authorId');
    expect(JSON.stringify(v.body)).not.toContain(String(a.id));
    // Order: the person's message, the notice it went to the ticket, then the team's reply.
    const kinds = v.body.messages.map((m) => m.kind);
    expect(kinds.slice(-3)).toEqual(['text', 'notice', 'team_reply']);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    const support = await admin();
    const t = await request(app).get(`/api/test-admin/support/ai/tickets/${ticketId}/conversations`).set(support.headers);
    const copy = t.body.conversations[0].messages.find((m) => m.role === 'team');
    expect(String(copy.authorId)).toBe(String(a.id));
  });

  test('each reply is copied once, however many syncs run, at once or again later', async () => {
    const { h, id, ticketId } = await escalated();
    const a = await admin();
    await takeover(ticketId, a.headers);
    await reply(ticketId, a.headers, 'Looking into it now.');
    const teamReplies = require('../src/modules/ai-support/team-replies');
    const ticket = await SupportTicket.findById(ticketId).lean();
    await Promise.all([teamReplies.syncTicket(ticket), teamReplies.syncTicket(ticket), view(h, id), view(h, id)]);
    await teamReplies.syncTicket(ticket);
    expect(await Message.countDocuments({ conversationId: id, role: 'team' })).toBe(1);
    expect((await Conversation.findById(id).lean()).messageCount).toBe(await Message.countDocuments({ conversationId: id }));
  });

  test('a reply whose copy failed arrives when the chat is opened, in its place in time', async () => {
    const { h, id, ticketId } = await escalated();
    const a = await admin();
    await takeover(ticketId, a.headers);
    const teamReplies = require('../src/modules/ai-support/team-replies');
    const spy = jest.spyOn(teamReplies, 'syncTicket').mockResolvedValueOnce(0); // the copy right after the reply is lost
    await reply(ticketId, a.headers, 'We have escalated this to the repair partner.');
    spy.mockRestore();
    expect(await Message.countDocuments({ conversationId: id, role: 'team' })).toBe(0);
    model();
    await say(h, id, 'Any update?', { clientMessageId: 'tr-late-1' });
    const v = await view(h, id);
    const texts = v.body.messages.map((m) => m.text);
    // The reply was written before "Any update?", so it is shown before it.
    expect(texts.indexOf('We have escalated this to the repair partner.')).toBeGreaterThan(-1);
    expect(texts.indexOf('We have escalated this to the repair partner.')).toBeLessThan(texts.indexOf('Any update?'));
  });

  test('only the raiser\'s own taken-over chats get replies: not another person\'s, not one that is not taken over', async () => {
    const mine = await escalated();
    const other = await escalated();
    const a = await admin();
    // A ticket whose link was forged to point at someone else's conversation, taken over and replied to.
    const forged = await SupportTicket.create({ raisedBy: { kind: 'user', id: mine.c._id }, category: 'other', subject: 'forged', description: 'x', source: 'ai_assistant', aiConversationId: other.id, slaDeadline: new Date(Date.now() + 3600e3) });
    await Conversation.updateOne({ _id: other.id }, { $set: { 'handoff.state': 'human_active', 'handoff.at': new Date(Date.now() - 1000) } });
    await reply(forged._id, a.headers, 'This must never reach the other person.');
    expect(await Message.countDocuments({ conversationId: other.id, role: 'team' })).toBe(0);
    await Conversation.updateOne({ _id: other.id }, { $set: { 'handoff.state': 'ticket_open' } });
    // My own chat, linked but NOT taken over: a reply stays on the ticket only.
    await reply(mine.ticketId, a.headers, 'Reply while the assistant still answers.');
    expect(await Message.countDocuments({ conversationId: mine.id, role: 'team' })).toBe(0);
    // Another person cannot open my chat to pull replies.
    expect((await view(other.h, mine.id)).status).toBe(404);
  });

  test('handing back copies the last replies first; later replies stay on the ticket; the AI answers again without seeing them', async () => {
    const { h, id, ticketId } = await escalated();
    const a = await admin();
    await takeover(ticketId, a.headers);
    const teamReplies = require('../src/modules/ai-support/team-replies');
    const spy = jest.spyOn(teamReplies, 'syncTicket').mockResolvedValueOnce(0);
    await reply(ticketId, a.headers, 'Your refund of Rs 499 is approved; it reaches you in 3 days.');
    spy.mockRestore();
    expect((await release(ticketId, a.headers)).body.conversations[0]).toMatchObject({ state: 'ticket_open', changed: true });
    expect(await Message.countDocuments({ conversationId: id, role: 'team' })).toBe(1);
    await reply(ticketId, a.headers, 'A reply after hand-back.');
    expect(await Message.countDocuments({ conversationId: id, role: 'team' })).toBe(1);
    model({ type: 'answer', message: 'Refunds go back to the original payment method.', sources: [] });
    const r = await say(h, id, 'how do refunds work?', { clientMessageId: 'tr-back-1' });
    expect(r.body.assistantMessage.kind).toBe('answer');
    // Team replies never reach the model.
    expect(allSent()).not.toMatch(/Rs 499|after hand-back/);
    // Taking over again does not copy the reply written while the assistant had the chat, nor any twice.
    await takeover(ticketId, a.headers);
    await reply(ticketId, a.headers, 'Back with you.');
    expect((await Message.find({ conversationId: id, role: 'team' }).lean()).map((m) => m.text)).toEqual([
      'Your refund of Rs 499 is approved; it reaches you in 3 days.', 'Back with you.',
    ]);
  });

  test('a final reply that resolves the ticket is shown; the next message is answered by the AI and not added to the closed ticket', async () => {
    const { h, id, ticketId } = await escalated();
    const a = await admin();
    await takeover(ticketId, a.headers);
    await reply(ticketId, a.headers, 'Fixed. Closing this ticket.', 'resolved');
    expect(teamIn((await view(h, id)).body).map((m) => m.text)).toEqual(['Fixed. Closing this ticket.']);
    const before = (await SupportTicket.findById(ticketId).lean()).messages.length;
    model({ type: 'answer', message: 'Glad it is sorted.', sources: [] });
    const r = await say(h, id, 'thanks', { clientMessageId: 'tr-closed-1' });
    expect(r.body.assistantMessage.kind).toBe('answer');
    expect((await SupportTicket.findById(ticketId).lean()).messages.length).toBe(before);
    expect((await Conversation.findById(id).lean()).handoff.state).toBe('none');
  });

  test('nothing the team or the person wrote, and no key, reaches the logs while replies are copied and usage recorded', async () => {
    const logger = require('../src/core/logger');
    const lines = [];
    const spies = ['info', 'warn', 'error', 'debug'].map((lvl) => jest.spyOn(logger, lvl).mockImplementation((...args) => { lines.push(JSON.stringify(args)); }));
    try {
      const { h, id, ticketId } = await escalated();
      const a = await admin();
      await takeover(ticketId, a.headers);
      model();
      await say(h, id, 'My secret word is pineapple-zebra', { clientMessageId: 'log-1' });
      await reply(ticketId, a.headers, 'Team says mango-kiwi-42');
      await view(h, id);
      await release(ticketId, a.headers);
      model({ type: 'answer', message: 'Assistant says papaya-77', sources: [], usage: { promptTokens: 10, completionTokens: 5 } });
      await say(h, id, 'Question with banana-31', { clientMessageId: 'log-2' });
    } finally { spies.forEach((sp) => sp.mockRestore()); }
    const all = lines.join('\n');
    expect(all).not.toMatch(/pineapple-zebra|mango-kiwi-42|papaya-77|banana-31|Bearer |test-key-not-real/);
  });

  test('a status note is copied like a reply, and card numbers in it are removed', async () => {
    const { h, id, ticketId } = await escalated();
    const a = await admin();
    await takeover(ticketId, a.headers);
    const s = await request(app).patch(`/api/test-admin/support/${ticketId}/status`).set(a.headers).send({ status: 'waiting_user', note: 'Was it the card 4111 1111 1111 1111? Please confirm.' });
    expect(s.status).toBe(200);
    const team = teamIn((await view(h, id)).body);
    expect(team).toHaveLength(1);
    expect(team[0].text).not.toContain('4111 1111 1111 1111');
    expect(team[0].redacted).toBe(true);
  });

  test('replying needs the support area: other admin roles, app users and no token are refused, and nothing is copied', async () => {
    const { c, id, ticketId } = await escalated();
    await takeover(ticketId, (await admin()).headers);
    for (const role of ['marketing', 'analyst', 'finance']) {
      expect([role, (await reply(ticketId, (await admin(role)).headers, 'not allowed')).status]).toEqual([role, 403]);
    }
    expect((await reply(ticketId, auth(c._id), 'not allowed')).status).toBe(403);
    const anon = await request(app).post(`/api/test-admin/support/${ticketId}/reply`).send({ text: 'x' });
    expect({ status: anon.status, body: anon.body }).toMatchObject({ status: 401 });
    expect(await Message.countDocuments({ conversationId: id, role: 'team' })).toBe(0);
  });
});

describe('the platform-wide daily budget, through the app', () => {
  test('each answered turn is settled with the tokens the provider reported, and stored per request', async () => {
    const c = await customer(); const h = auth(c._id);
    const id = await startChat(h);
    model({ type: 'answer', message: 'Refunds go back to the original payment method.', sources: [], usage: { promptTokens: 1400, completionTokens: 90 } });
    expect((await say(h, id, 'how do refunds work?', { clientMessageId: 'b-1' })).status).toBe(200);
    const day = require('../src/modules/ai-support/budget').utcDay(Date.now());
    const st = await require('../src/modules/ai-support/budget').status(day);
    expect(st).toMatchObject({ usedTokens: 1490, heldTokens: 0, turns: 1 });
    const rows = await Usage.find({ conversationId: id }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'ok', promptTokens: 1400, completionTokens: 90, chargedTokens: 1490, usageReported: true, costNano: null });
    expect(String(rows[0].owner.id)).toBe(String(c._id));
  });

  test('an answer with no usage reported is charged the per-call estimate, never nothing', async () => {
    const c = await customer(); const h = auth(c._id);
    const id = await startChat(h);
    model({ type: 'answer', message: 'Usually within a day.', sources: [] });
    await say(h, id, 'how long does a refund take?', { clientMessageId: 'b-2' });
    const st = await require('../src/modules/ai-support/budget').status();
    expect(st.usedTokens).toBe(config.aiSupport.budget.callTokens);
    expect(await Usage.findOne({ conversationId: id }).lean()).toMatchObject({ estimated: true, usageReported: false });
  });

  test('budget used up: 429 AI_BUDGET_EXHAUSTED, no model call, nothing saved, an urgent alert, and a ticket still works', async () => {
    config.aiSupport.budget.dailyTokens = 2000; // less than one request's hold (AI_SUPPORT_BUDGET_CALL_TOKENS 3000)
    const c = await customer(); const h = auth(c._id);
    const id = await startChat(h);
    model();
    const r = await say(h, id, 'how do refunds work?', { clientMessageId: 'b-3' });
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('AI_BUDGET_EXHAUSTED');
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    expect(await Message.countDocuments({ conversationId: id })).toBe(0);
    await new Promise((res) => setTimeout(res, 50));
    expect(await OpsAlert.findOne({ openKey: new RegExp('^ai-support:budget-exhausted:') }).lean()).toMatchObject({ urgent: true });
    const e = await request(app).post(`/api/ai-support/conversations/${id}/escalate`).set(h).send({ category: 'other' });
    expect(e.status).toBe(201);
  });

  test('budget store failing: 503, no model call, nothing saved, alerted; a ticket still works; it recovers by itself', async () => {
    const redis = require('../src/config/redis').redis;
    const c = await customer(); const h = auth(c._id);
    const id = await startChat(h);
    redis.aisupBudgetReserve = async () => { throw new Error('ERR script'); };
    model();
    const r = await say(h, id, 'where is my booking?', { clientMessageId: 'b-4' });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('AI_BUDGET_UNAVAILABLE');
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    expect(await Message.countDocuments({ conversationId: id })).toBe(0);
    await new Promise((res) => setTimeout(res, 50));
    expect(await OpsAlert.findOne({ openKey: 'ai-support:accounting:redis' }).lean()).toMatchObject({ urgent: true });
    expect((await request(app).post(`/api/ai-support/conversations/${id}/escalate`).set(h).send({ category: 'other' })).status).toBe(201);
    delete redis.aisupBudgetReserve; // Redis is back: the script is defined again on the next call
    model({ type: 'answer', message: 'Your ticket is open; the team will reply there.', sources: [] });
    expect((await say(h, id, 'where is my booking?', { clientMessageId: 'b-4' })).status).toBe(200);
  });

  test('in production with no limit set the assistant reports itself off and does not answer', async () => {
    Object.assign(config.aiSupport.budget, { dailyTokens: 0, dailyCost: 0 });
    config.env = 'production';
    const c = await customer(); const h = auth(c._id);
    const st = await request(app).get('/api/ai-support/status').set(h);
    expect({ status: st.status, body: st.body }).toMatchObject({ status: 200, body: { enabled: false } });
    const id = await startChat(h);
    model();
    const r = await say(h, id, 'hello', { clientMessageId: 'b-5' });
    expect(r.status).toBe(503);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
  });

  test('a message in a taken-over chat holds no budget', async () => {
    const { h, id, ticketId } = await escalated();
    await takeover(ticketId, (await admin()).headers);
    model();
    await say(h, id, 'still waiting', { clientMessageId: 'b-6' });
    expect((await require('../src/modules/ai-support/budget').status()).turns).toBe(0);
  });
});

describe('admin usage view', () => {
  test('support staff see daily and monthly usage and today\'s budget; other roles and app users cannot', async () => {
    const c = await customer(); const h = auth(c._id);
    const id = await startChat(h);
    model({ type: 'answer', message: 'Here is how it works.', sources: [], usage: { promptTokens: 1000, completionTokens: 100 } });
    await say(h, id, 'how does it work?', { clientMessageId: 'u-1' });
    const s = await request(app).get('/api/test-admin/support/ai/usage?days=7').set((await admin('support')).headers);
    expect(s.status).toBe(200);
    expect(s.body.days[0]).toMatchObject({ requests: 1, answered: 1, chargedTokens: 1100 });
    expect(s.body.budget.today).toMatchObject({ usedTokens: 1100, limits: { tokens: 2_000_000 } });
    expect(s.body.currency).toBe('USD');
    expect(JSON.stringify(s.body)).not.toMatch(/how does it work|Here is how/);
    for (const role of ['marketing', 'analyst']) {
      expect([role, (await request(app).get('/api/test-admin/support/ai/usage').set((await admin(role)).headers)).status]).toEqual([role, 403]);
    }
    expect((await request(app).get('/api/test-admin/support/ai/usage').set(h)).status).toBe(403);
  });
});

describe('conversation and ticket ownership on every path', () => {
  test('a malformed or someone else\'s conversation id is a 404 on read, send and escalate', async () => {
    const mine = await escalated();
    const other = await customer(); const oh = auth(other._id);
    for (const r of [await view(oh, mine.id), await say(oh, mine.id, 'hi'), await request(app).post(`/api/ai-support/conversations/${mine.id}/escalate`).set(oh).send({})]) {
      expect(r.status).toBe(404);
    }
    expect((await view(oh, new mongoose.Types.ObjectId())).status).toBe(404);
  });
});
