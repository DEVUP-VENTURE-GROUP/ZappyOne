// Booking lookups by reference, bounded queries, message pages, and a hand-back that never loses a team
// reply. Through the real app and an in-memory MongoDB, with the AI MODEL MOCKED (completeWithFallback):
// no request reaches a provider.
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
let app; let User; let Worker; let SupportTicket; let Conversation; let Message; let tools; let svc; let teamReplies;
let n = 0;
const saved = { ...config.aiSupport, budget: { ...config.aiSupport.budget } };

beforeAll(async () => {
  await startMongo();
  app = require('../src/app')();
  User = require('../src/modules/user/user.model');
  Worker = require('../src/modules/worker/worker.model');
  SupportTicket = require('../src/modules/engagement/support-ticket.model');
  Conversation = require('../src/modules/ai-support/conversation.model');
  Message = require('../src/modules/ai-support/message.model');
  tools = require('../src/modules/ai-support/tools');
  svc = require('../src/modules/ai-support/ai-support.service');
  teamReplies = require('../src/modules/ai-support/team-replies');
  await Message.syncIndexes();
});
afterAll(async () => { Object.assign(config.aiSupport, saved); await stopMongo(); });
beforeEach(async () => {
  jest.restoreAllMocks();
  provider.completeWithFallback.mockReset();
  provider.completeWithFallback.mockImplementation(async () => { throw new Error('the model must not be called here'); });
  Object.assign(config.aiSupport, { ...saved, enabled: true, budget: { ...saved.budget, dailyTokens: 2_000_000, dailyCost: 0 } });
  config.env = 'test';
  require('../src/modules/ai-support/limiter').deps.isReady = () => true;
  await require('../src/config/redis').redis.flushall();
});

const { signAccessToken } = require('../src/modules/auth/token.service');
const auth = (id, role = 'user') => ({ Authorization: `Bearer ${signAccessToken({ sub: String(id), role })}`, 'X-Forwarded-For': `10.6.${Math.floor(n / 250)}.${(n++) % 250}` });
const customer = async () => { n += 1; return User.create({ name: `Neha Rao ${n}`, phone: `73${String(n).padStart(8, '0')}` }); };
const pro = async () => { n += 1; return Worker.create({ name: `Arjun Das ${n}`, phone: `72${String(n).padStart(8, '0')}` }); };
const admin = async () => ({ headers: { Authorization: `Bearer ${await adminToken('support')}` } });
const view = (h, id, q = '') => request(app).get(`/api/ai-support/conversations/${id}${q}`).set(h);
const takeover = (t, h) => request(app).post(`/api/test-admin/support/ai/tickets/${t}/takeover`).set(h).send({});
const release = (t, h) => request(app).post(`/api/test-admin/support/ai/tickets/${t}/release`).set(h).send({});
const reply = (t, h, text) => request(app).post(`/api/test-admin/support/${t}/reply`).set(h).send({ text });

async function escalated() {
  const c = await customer(); const h = auth(c._id);
  const id = (await request(app).post('/api/ai-support/conversations').set(h).send({})).body.conversation._id;
  const e = await request(app).post(`/api/ai-support/conversations/${id}/escalate`).set(h).send({ category: 'order' });
  return { c, h, id, ticketId: e.body.ticket.id };
}

describe('get_booking: the reference is matched in the database, inside the person\'s own records', () => {
  const repair = (doc) => mongoose.connection.collection('repairbookings').insertOne({
    vertical: 'mobile', status: 'REPAIR_IN_PROGRESS', paymentMethod: 'upi', paymentStatus: 'paid', priceSnapshot: { totalPaise: 99900 },
    createdAt: new Date(), updatedAt: new Date(), ...doc,
  });

  test('the right reference returns that booking; another account\'s reference, or an unknown one, finds nothing', async () => {
    const me = await customer(); const other = await customer();
    await repair({ reference: 'ZRMINE0001', userId: me._id });
    await repair({ reference: 'ZROTHER001', userId: other._id });
    const ctx = { role: 'user', sub: String(me._id) };
    expect(await tools.runTool(ctx, 'get_booking', { reference: 'zrmine0001' })).toMatchObject({ ok: true, result: { found: true, booking: { reference: 'ZRMINE0001' } } });
    expect(await tools.runTool(ctx, 'get_booking', { reference: 'ZROTHER001' })).toEqual({ ok: true, result: { found: false } });
    expect(await tools.runTool(ctx, 'get_booking', { reference: 'ZRNOPE0000' })).toEqual({ ok: true, result: { found: false } });
  });

  test('the query itself carries the owner and the reference: no other booking is read', async () => {
    const me = await customer();
    for (let i = 0; i < 30; i += 1) await repair({ reference: `ZRMANY${String(i).padStart(4, '0')}`, userId: me._id });
    const { RepairBooking } = require('../src/modules/repair/models/booking.model');
    const spy = jest.spyOn(RepairBooking, 'find');
    const row = await tools.bookingByReference({ role: 'user', sub: String(me._id) }, 'ZRMANY0003');
    expect(row.reference).toBe('ZRMANY0003');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toEqual({ userId: me._id, reference: 'ZRMANY0003' });
  });

  test('orders and event bookings (id-tail references) match on the id inside the owner\'s records only', async () => {
    const me = await customer(); const other = await customer();
    const mine = new mongoose.Types.ObjectId(); const theirs = new mongoose.Types.ObjectId();
    const base = { status: 'completed', pricing: { totalPaise: 50000 }, createdAt: new Date(), updatedAt: new Date() };
    await mongoose.connection.collection('orders').insertMany([{ _id: mine, userId: me._id, ...base }, { _id: theirs, userId: other._id, ...base }]);
    const ctx = { role: 'user', sub: String(me._id) };
    const ref = (id) => `ORD-${String(id).slice(-6).toUpperCase()}`;
    expect((await tools.bookingByReference(ctx, ref(mine))).reference).toBe(ref(mine));
    expect(await tools.bookingByReference(ctx, ref(theirs))).toBeNull();
    expect(tools.referenceFilter('order', 'userId', me._id, 'EVT-ABCDEF')).toBeNull(); // wrong prefix for the engine
  });

  test('a pro looks up by the pro\'s ownership field, never a customer\'s', async () => {
    const w = await pro(); const c = await customer();
    await repair({ reference: 'ZRJOB00001', userId: c._id, workerId: w._id });
    await repair({ reference: 'ZRJOB00002', userId: c._id });
    const ctx = { role: 'worker', sub: String(w._id) };
    expect((await tools.bookingByReference(ctx, 'ZRJOB00001')).reference).toBe('ZRJOB00001');
    expect(await tools.bookingByReference(ctx, 'ZRJOB00002')).toBeNull();
    expect(await tools.bookingByReference({ role: 'user', sub: String(w._id) }, 'ZRJOB00001')).toBeNull();
  });
});

describe('bounded queries', () => {
  test('a ticket is read for the handover without its message list', async () => {
    const { c, id, ticketId } = await escalated();
    await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { $each: Array.from({ length: 300 }, (_, i) => ({ from: 'admin', text: `old ${i}`, at: new Date() })) } } });
    const conv = await Conversation.findById(id).lean();
    const t = await require('../src/modules/ai-support/escalation').openTicketOf({ role: 'user', sub: String(c._id) }, conv);
    expect(t).toMatchObject({ status: expect.any(String), subject: expect.any(String) });
    expect(t).not.toHaveProperty('messages');
  });

  test('a page of the ticket is sliced in the database at a cursor: at most one page comes back, only to its owner', async () => {
    const { c, ticketId } = await escalated();
    await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { $each: Array.from({ length: 130 }, (_, i) => ({ from: i % 2 ? 'admin' : 'user', text: `m${i}`, at: new Date() })) } } });
    const owner = { kind: 'user', id: c._id };
    const tid = new mongoose.Types.ObjectId(ticketId);
    const base = (await SupportTicket.findById(ticketId).lean()).messages.length - 130; // the opening description
    const p0 = await teamReplies.rawPage(tid, owner, base);
    expect(p0).toHaveLength(teamReplies.PAGE_SIZE);
    expect(p0[0].text).toBe('m0'); // in the order they were saved
    const p2 = await teamReplies.rawPage(tid, owner, base + 100);
    expect(p2).toHaveLength(30);
    expect(await teamReplies.ticketLength(tid, owner)).toBe(base + 130);
    // Another owner gets nothing at all from this ticket.
    expect(await teamReplies.rawPage(tid, { kind: 'user', id: new mongoose.Types.ObjectId() }, 0)).toBeNull();
  });
});

describe('message pages: the latest page first, a stable cursor for earlier ones', () => {
  async function chatWith(count, { sameTime = 0 } = {}) {
    const c = await customer(); const h = auth(c._id);
    const conv = await Conversation.create({ owner: { kind: 'user', id: c._id }, audience: 'customer' });
    const t0 = Date.now() - count * 1000;
    const docs = Array.from({ length: count }, (_, i) => ({
      conversationId: conv._id, owner: conv.owner, role: i % 2 ? 'assistant' : 'user', kind: i % 2 ? 'answer' : 'text', text: `msg ${i}`,
      // The last `sameTime` messages share one millisecond, so only the id can order them.
      createdAt: new Date(i >= count - sameTime ? t0 + (count - sameTime) * 1000 : t0 + i * 1000),
    }));
    await Message.insertMany(docs);
    return { c, h, id: String(conv._id) };
  }

  test('an older conversation shows its NEWEST messages, oldest first, with a cursor to the page before', async () => {
    const { h, id } = await chatWith(250);
    const r = await view(h, id);
    expect(r.status).toBe(200);
    expect(r.body.messages).toHaveLength(svc.PAGE.size);
    expect(r.body.messages[0].text).toBe('msg 150');
    expect(r.body.messages.at(-1).text).toBe('msg 249');
    expect(r.body.page).toMatchObject({ hasMore: true, before: expect.any(String) });
  });

  test('walking back through every page returns each message exactly once, in order, even with equal timestamps', async () => {
    const { h, id } = await chatWith(237, { sameTime: 60 });
    const seen = [];
    let before = '';
    for (let i = 0; i < 20; i += 1) {
      const r = await view(h, id, `?limit=40${before ? `&before=${encodeURIComponent(before)}` : ''}`);
      expect(r.status).toBe(200);
      seen.unshift(...r.body.messages.map((m) => m._id));
      if (!r.body.page.hasMore) break;
      before = r.body.page.before;
    }
    expect(seen).toHaveLength(237);
    expect(new Set(seen).size).toBe(237);
    const all = await Message.find({ conversationId: id }).sort({ createdAt: 1, _id: 1 }).lean();
    expect(seen).toEqual(all.map((m) => String(m._id)));
  });

  test('limits are bounded; a forged cursor is a 400; another account cannot page my conversation', async () => {
    const { h, id } = await chatWith(30);
    expect((await view(h, id, '?limit=5000')).body.page.limit).toBe(svc.PAGE.max);
    expect((await view(h, id, '?before=not-a-cursor')).status).toBe(400);
    expect((await view(h, id, `?before=${Buffer.from('1.zzz').toString('base64url')}`)).body.code).toBe('BAD_CURSOR');
    const stranger = await customer();
    expect((await view(auth(stranger._id), id)).status).toBe(404);
  });

  test('a team reply in a long conversation is on the latest page', async () => {
    const { h, id, ticketId } = await escalated();
    await Message.insertMany(Array.from({ length: 220 }, (_, i) => ({ conversationId: id, owner: { kind: 'user', id: new mongoose.Types.ObjectId() }, role: 'user', kind: 'text', text: `old ${i}`, createdAt: new Date(Date.now() - 86400e3 + i) })));
    const a = await admin();
    await takeover(ticketId, a.headers);
    await reply(ticketId, a.headers, 'Your technician is on the way.');
    const r = await view(h, id);
    expect(r.body.messages.map((m) => m.text)).toContain('Your technician is on the way.');
  });
});

describe('catch-up and hand-back never lose a team reply', () => {
  test('more replies than one page are all copied, oldest first, exactly once', async () => {
    const { id, ticketId } = await escalated();
    const a = await admin();
    await takeover(ticketId, a.headers);
    const conv = await Conversation.findById(id).lean();
    const at = new Date(conv.handoff.at).getTime();
    await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { $each: Array.from({ length: 120 }, (_, i) => ({ from: 'admin', text: `reply ${i}`, at: new Date(at + 1000 + i) })) } } });
    expect(await teamReplies.catchUp(conv)).toEqual({ copied: 120, complete: true });
    expect(await teamReplies.catchUp(conv)).toEqual({ copied: 0, complete: true });
    const copies = await Message.find({ conversationId: id, role: 'team' }).sort({ createdAt: 1, _id: 1 }).lean();
    expect(copies.map((m) => m.text)).toEqual(Array.from({ length: 120 }, (_, i) => `reply ${i}`));
  });

  test('a copy that fails during hand-back: 503, the chat stays with the team, no notice; the retry finishes it, once', async () => {
    const { h, id, ticketId } = await escalated();
    const a = await admin();
    await takeover(ticketId, a.headers);
    jest.spyOn(teamReplies, 'syncTicket').mockResolvedValueOnce(0); // the copy right after the reply is lost
    await reply(ticketId, a.headers, 'Refund approved.');
    const real = Message.create.bind(Message);
    let failures = 0;
    const spy = jest.spyOn(Message, 'create').mockImplementation((doc, ...rest) => {
      if (doc?.kind === 'team_reply') { failures += 1; return Promise.reject(new Error('db write failed')); }
      return real(doc, ...rest);
    });
    const r1 = await release(ticketId, a.headers);
    expect(r1.status).toBe(503);
    expect(r1.body.code).toBe('HANDBACK_INCOMPLETE');
    let conv = await Conversation.findById(id).lean();
    expect(conv.handoff.state).toBe('handing_back'); // still with the team (it behaves as human_active) until every reply is in
    expect(conv.teamSync).toMatchObject({ until: null, backTo: { state: 'ticket_open' }, lastError: 'copy_failed' });
    expect(await Message.countDocuments({ conversationId: id, kind: 'notice', text: /answering again/ })).toBe(0);
    // While it is still with the team, the person's messages keep going to the ticket, never the model.
    const s = await request(app).post(`/api/ai-support/conversations/${id}/messages`).set(h).send({ text: 'hello?', clientMessageId: 'hb-1' });
    expect(s.body.assistantMessage.kind).toBe('notice');
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    expect(failures).toBeGreaterThanOrEqual(2); // the send tried to finish the hand-back too, and could not

    spy.mockRestore();
    const r2 = await release(ticketId, a.headers);
    expect(r2.status).toBe(200);
    expect(r2.body.conversations[0]).toMatchObject({ state: 'ticket_open', changed: true });
    conv = await Conversation.findById(id).lean();
    expect(conv.handoff.state).toBe('ticket_open');
    expect((await Message.find({ conversationId: id, role: 'team' }).lean()).map((m) => m.text)).toEqual(['Refund approved.']);
    expect(await Message.countDocuments({ conversationId: id, kind: 'notice', text: /answering again/ })).toBe(1);
    // A third hand-back changes nothing and copies nothing again.
    const r3 = await release(ticketId, a.headers);
    expect(r3.body.conversations[0]).toMatchObject({ changed: false });
    expect(await Message.countDocuments({ conversationId: id, role: 'team' })).toBe(1);
    expect(conv.messageCount + 0).toBe(await Message.countDocuments({ conversationId: id }));
  });

  test('a resolved ticket whose catch-up fails keeps the chat with the team until the copy succeeds', async () => {
    const { h, id, ticketId } = await escalated();
    const a = await admin();
    await takeover(ticketId, a.headers);
    jest.spyOn(teamReplies, 'syncTicket').mockResolvedValueOnce(0);
    await request(app).post(`/api/test-admin/support/${ticketId}/reply`).set(a.headers).send({ text: 'Fixed, closing.', status: 'resolved' });
    const real = Message.create.bind(Message);
    const spy = jest.spyOn(Message, 'create').mockImplementation((doc, ...rest) => (doc?.kind === 'team_reply' ? Promise.reject(new Error('db')) : real(doc, ...rest)));
    const s1 = await request(app).post(`/api/ai-support/conversations/${id}/messages`).set(h).send({ text: 'thanks', clientMessageId: 'rc-1' });
    expect(s1.body.assistantMessage.kind).toBe('notice'); // still with the team: nothing goes to the model yet
    expect((await Conversation.findById(id).lean()).handoff.state).toBe('handing_back');
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    spy.mockRestore();
    provider.completeWithFallback.mockResolvedValue({ text: JSON.stringify({ type: 'answer', message: 'Glad it is sorted.' }), model: 'mock' });
    const s2 = await request(app).post(`/api/ai-support/conversations/${id}/messages`).set(h).send({ text: 'thanks again', clientMessageId: 'rc-2' });
    expect(s2.body.assistantMessage.kind).toBe('answer');
    expect((await Message.find({ conversationId: id, role: 'team' }).lean()).map((m) => m.text)).toEqual(['Fixed, closing.']);
  });

  test('a reply that lands while the hand-back switches state is still copied (the window ends at the switch)', async () => {
    const { id, ticketId } = await escalated();
    const a = await admin();
    await takeover(ticketId, a.headers);
    const conv = await Conversation.findById(id).lean();
    const realUpdate = Conversation.findOneAndUpdate.bind(Conversation);
    jest.spyOn(Conversation, 'findOneAndUpdate').mockImplementationOnce((...args) => ({
      // Between the first catch-up and the switch, an admin reply is saved (its live copy raced and lost).
      lean: async () => {
        await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { from: 'admin', text: 'Just in time.', at: new Date() } } });
        return realUpdate(...args).lean();
      },
    }));
    const back = await teamReplies.handBack(conv, { 'handoff.state': 'ticket_open', 'handoff.by': null });
    expect(back).toMatchObject({ changed: true, complete: true });
    expect((await Message.find({ conversationId: id, role: 'team' }).lean()).map((m) => m.text)).toEqual(['Just in time.']);
  });
});
