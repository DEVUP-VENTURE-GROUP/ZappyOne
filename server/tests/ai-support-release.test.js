// CP1 release readiness, through the real app and database with the AI MODEL MOCKED
// (ai/provider completeWithFallback): no request reaches OpenRouter.
//   - team replies: while a team member has taken over, their ticket replies show in the chat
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
let app; let User; let SupportTicket; let Conversation; let Message;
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
  await Message.syncIndexes();
});
afterAll(async () => { Object.assign(config.aiSupport, savedSupport); await stopMongo(); });
beforeEach(async () => {
  sent = [];
  provider.completeWithFallback.mockReset();
  Object.assign(config.aiSupport, { ...savedSupport, enabled: true, budget: { ...savedSupport.budget, dailyTokens: 2_000_000, dailyCost: 0 }, pricing: '' });
  config.env = 'test';
  require('../src/modules/ai-support/limiter').deps.isReady = () => true;
  await require('../src/config/redis').redis.flushall();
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

  test('nothing the team or the person wrote, and no key, reaches the logs while replies are copied', async () => {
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
