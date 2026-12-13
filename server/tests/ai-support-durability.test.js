// Release blockers 1, 2, 4 and 5: a hand-back that never loses a team reply, a ticket append that is atomic
// with the ticket's status, human support that works with the AI switched off, and sends that survive an
// interruption. Through the real app and an in-memory MongoDB, with the AI MODEL MOCKED
// (completeWithFallback): no request reaches a provider and no key is used.
jest.mock('../src/modules/ai/provider', () => {
  const actual = jest.requireActual('../src/modules/ai/provider');
  return { ...actual, getProvider: () => ({ name: 'mock', enabled: () => true }), completeWithFallback: jest.fn() };
});

const mongoose = require('mongoose');
const request = require('supertest');
const { startMongo, stopMongo, adminToken } = require('./helpers');
const provider = require('../src/modules/ai/provider');
const config = require('../src/config');

jest.setTimeout(240000);
let app; let User; let Worker; let SupportTicket; let Conversation; let Message; let teamReplies; let turns; let escalation;
let n = 0;
const saved = { ...config.aiSupport, budget: { ...config.aiSupport.budget } };
const savedTiming = {};

beforeAll(async () => {
  await startMongo();
  app = require('../src/app')();
  User = require('../src/modules/user/user.model');
  Worker = require('../src/modules/worker/worker.model');
  SupportTicket = require('../src/modules/engagement/support-ticket.model');
  Conversation = require('../src/modules/ai-support/conversation.model');
  Message = require('../src/modules/ai-support/message.model');
  teamReplies = require('../src/modules/ai-support/team-replies');
  turns = require('../src/modules/ai-support/turns');
  escalation = require('../src/modules/ai-support/escalation');
  Object.assign(savedTiming, { ...teamReplies.TIMING, lease: turns.LEASE.ms });
  await Message.syncIndexes();
});
afterAll(async () => { Object.assign(config.aiSupport, saved); await stopMongo(); });
beforeEach(async () => {
  jest.restoreAllMocks();
  Object.assign(teamReplies.TIMING, { leaseMs: savedTiming.leaseMs, sealMs: savedTiming.sealMs });
  turns.LEASE.ms = savedTiming.lease;
  provider.completeWithFallback.mockReset();
  provider.completeWithFallback.mockImplementation(async () => { throw new Error('the model must not be called here'); });
  Object.assign(config.aiSupport, { ...saved, enabled: true, budget: { ...saved.budget, dailyTokens: 2_000_000, dailyCost: 0 } });
  config.env = 'test';
  require('../src/modules/ai-support/limiter').deps.isReady = () => true;
  await require('../src/config/redis').redis.flushall();
});

const { signAccessToken } = require('../src/modules/auth/token.service');
const auth = (id, role = 'user') => ({ Authorization: `Bearer ${signAccessToken({ sub: String(id), role })}`, 'X-Forwarded-For': `10.9.${Math.floor(n / 250)}.${(n++) % 250}` });
const customer = async () => { n += 1; return User.create({ name: `Meera Iyer ${n}`, phone: `75${String(n).padStart(8, '0')}` }); };
const pro = async () => { n += 1; return Worker.create({ name: `Ravi Kumar ${n}`, phone: `76${String(n).padStart(8, '0')}` }); };
const admin = async () => ({ Authorization: `Bearer ${await adminToken('support')}` });
const view = (h, id) => request(app).get(`/api/ai-support/conversations/${id}`).set(h);
const say = (h, id, text, clientMessageId) => request(app).post(`/api/ai-support/conversations/${id}/messages`).set(h).send({ text, clientMessageId });
const takeover = (t, a) => request(app).post(`/api/test-admin/support/ai/tickets/${t}/takeover`).set(a).send({});
const release = (t, a) => request(app).post(`/api/test-admin/support/ai/tickets/${t}/release`).set(a).send({});
const reply = (t, a, text, status) => request(app).post(`/api/test-admin/support/${t}/reply`).set(a).send({ text, ...(status ? { status } : {}) });
const setStatus = (t, a, status) => request(app).patch(`/api/test-admin/support/${t}/status`).set(a).send({ status });
const answerWith = (message) => provider.completeWithFallback.mockResolvedValue({ text: JSON.stringify({ type: 'answer', message }), model: 'mock' });
const teamTexts = async (id) => (await Message.find({ conversationId: id, role: 'team' }).sort({ createdAt: 1, _id: 1 }).lean()).map((m) => m.text);
const notices = (id, re) => Message.countDocuments({ conversationId: id, kind: 'notice', text: re });
const budgetKeys = async () => (await require('../src/config/redis').redis.keys('*aisup*')).filter((k) => k.includes('{aisup-global}'));
const ticketTexts = async (t) => (await SupportTicket.findById(t).lean()).messages.map((m) => m.text);

/** A customer chat with an open ticket, taken over by the team. */
async function takenOver({ who = 'customer' } = {}) {
  const person = who === 'pro' ? await pro() : await customer();
  const role = who === 'pro' ? 'worker' : 'user';
  const h = auth(person._id, role);
  const id = (await request(app).post('/api/ai-support/conversations').set(h).send({})).body.conversation._id;
  const ticketId = (await request(app).post(`/api/ai-support/conversations/${id}/escalate`).set(h).send({ category: 'order' })).body.ticket.id;
  const a = await admin();
  expect((await takeover(ticketId, a)).status).toBe(200);
  return { person, h, id, ticketId, a, role };
}

/** Make the copy of team replies whose text matches `re` fail, until restored. */
function failCopiesOf(re) {
  const real = Message.create.bind(Message);
  return jest.spyOn(Message, 'create').mockImplementation((doc, ...rest) => (doc?.kind === 'team_reply' && re.test(doc.text) ? Promise.reject(new Error('db write failed')) : real(doc, ...rest)));
}

describe('blocker 1: the hand-back is loss-proof', () => {
  test('the final catch-up fails after the first one succeeded: reverted to handing_back, 503, no notice; the retry delivers it once', async () => {
    const { id, ticketId, a } = await takenOver();
    await reply(ticketId, a, 'First reply.');
    const realFOU = Conversation.findOneAndUpdate.bind(Conversation);
    let raced = false;
    jest.spyOn(Conversation, 'findOneAndUpdate').mockImplementation((filter, update, ...rest) => {
      // At the switch: a reply is saved just before it (its live copy lost the race), and its copy will fail.
      if (!raced && update?.$set?.['teamSync.until']) {
        raced = true;
        return { lean: async () => { await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { from: 'admin', text: 'Just in time.', at: new Date() } } }); return realFOU(filter, update, ...rest).lean(); } };
      }
      return realFOU(filter, update, ...rest);
    });
    const spy = failCopiesOf(/Just in time/);
    const r1 = await release(ticketId, a);
    expect(r1.status).toBe(503);
    expect(r1.body.code).toBe('HANDBACK_INCOMPLETE');
    let conv = await Conversation.findById(id).lean();
    expect(conv.handoff.state).toBe('handing_back');
    expect(conv.teamSync).toMatchObject({ until: null, lastError: 'confirm_copy_failed' });
    expect(await notices(id, /answering again/)).toBe(0);
    expect(await teamTexts(id)).toEqual(['First reply.']);
    spy.mockRestore();
    const r2 = await release(ticketId, a);
    expect(r2.status).toBe(200);
    conv = await Conversation.findById(id).lean();
    expect(conv.handoff.state).toBe('ticket_open');
    expect(await teamTexts(id)).toEqual(['First reply.', 'Just in time.']);
    expect(await notices(id, /answering again/)).toBe(1);
    expect(conv.messageCount).toBe(await Message.countDocuments({ conversationId: id }));
  });

  test('a reply stamped before the hand-back but saved after it is copied by its own save, or by opening the chat if that fails', async () => {
    const { h, id, ticketId, a } = await takenOver();
    expect((await release(ticketId, a)).status).toBe(200);
    const w = (await Conversation.findById(id).lean()).teamSync;
    const until = new Date(w.until);
    const inside = (k) => new Date(new Date(w.from).getTime() + (until.getTime() - new Date(w.from).getTime()) * k); // inside the takeover window
    // An admin reply written a moment before the switch, whose save lands after it.
    await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { from: 'admin', text: 'Written before the switch.', at: inside(0.5) } } });
    await teamReplies.syncTicket(await SupportTicket.findById(ticketId).lean()); // what the reply's save does next
    expect(await teamTexts(id)).toEqual(['Written before the switch.']);
    // Another one, whose live copy fails: opening the chat brings it in while the window is not sealed.
    await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { from: 'admin', text: 'Also before.', at: inside(0.9) } } });
    jest.spyOn(teamReplies, 'syncTicket').mockResolvedValueOnce(0);
    await view(h, id);
    expect(await teamTexts(id)).toEqual(['Written before the switch.', 'Also before.']);
    // A reply written AFTER the hand-back stays on the ticket only.
    await reply(ticketId, a, 'After the hand-back.');
    await view(h, id);
    expect(await teamTexts(id)).toEqual(['Written before the switch.', 'Also before.']);
    // Once settled, the window is sealed and no longer scanned.
    teamReplies.TIMING.sealMs = 0;
    await view(h, id);
    expect((await Conversation.findById(id).lean()).teamSync.done).toBe(true);
  });

  test('a staff reply arriving through the API during the hand-back is in the chat, once, before it is handed back', async () => {
    const { id, ticketId, a } = await takenOver();
    const realCatchUp = teamReplies.catchUp;
    let injected = false;
    jest.spyOn(Message, 'find').mockImplementation(function find(...args) {
      if (!injected && args[0]?.ticketMessageId) {
        injected = true;
        // While the hand-back reads what is already copied, a team member replies.
        return { select: () => ({ limit: () => ({ lean: async () => { await reply(ticketId, a, 'Mid hand-back.'); return []; } }) }) };
      }
      return jest.requireActual('mongoose').Model.find.apply(this, args);
    });
    await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { from: 'admin', text: 'Earlier reply.', at: new Date() } } });
    const r = await release(ticketId, a);
    expect(realCatchUp).toBeDefined();
    expect(r.status).toBe(200);
    expect((await teamTexts(id)).sort()).toEqual(['Earlier reply.', 'Mid hand-back.']);
    expect((await Conversation.findById(id).lean()).handoff.state).toBe('ticket_open');
  });

  test('retry after failure resumes from the saved cursor; the cursor never passes a reply that is not in the chat', async () => {
    const { id, ticketId, a } = await takenOver();
    const at = Date.now() + 1000;
    await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { $each: Array.from({ length: 5 }, (_, i) => ({ from: 'admin', text: `r${i}`, at: new Date(at + i) })) } } });
    const spy = failCopiesOf(/^r3$/);
    expect((await release(ticketId, a)).status).toBe(503);
    const mid = await Conversation.findById(id).lean();
    expect(await teamTexts(id)).toEqual(['r0', 'r1', 'r2']);
    const len = (await SupportTicket.findById(ticketId).lean()).messages.length;
    expect(mid.teamSync.index).toBe(len - 2); // stopped AT r3, not past it
    spy.mockRestore();
    expect((await release(ticketId, a)).status).toBe(200);
    expect(await teamTexts(id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4']);
  });

  test('no duplicate team messages, however many syncs, opens and hand-backs run at once', async () => {
    const { h, id, ticketId, a } = await takenOver();
    const at = Date.now() + 1000;
    await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { $each: Array.from({ length: 60 }, (_, i) => ({ from: 'admin', text: `d${i}`, at: new Date(at + i) })) } } });
    const ticket = await SupportTicket.findById(ticketId).lean();
    await Promise.all([teamReplies.syncTicket(ticket), view(h, id), teamReplies.syncTicket(ticket), release(ticketId, a), view(h, id), release(ticketId, a)]);
    await release(ticketId, a);
    const texts = await teamTexts(id);
    expect(texts).toHaveLength(60);
    expect(new Set(texts).size).toBe(60);
    expect(await notices(id, /answering again/)).toBe(1);
  });

  test('a hand-back left unfinished is completed when the person reopens the chat', async () => {
    const { h, id, ticketId, a } = await takenOver();
    await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { from: 'admin', text: 'Your refund is approved.', at: new Date(Date.now() + 1000) } } });
    const spy = failCopiesOf(/refund/);
    expect((await release(ticketId, a)).status).toBe(503);
    spy.mockRestore();
    const r = await view(h, id);
    expect(r.status).toBe(200);
    expect(r.body.conversation.handoff.state).toBe('ticket_open');
    expect(r.body.messages.map((m) => m.text)).toEqual(expect.arrayContaining(['Your refund is approved.', expect.stringMatching(/answering again/)]));
    expect(await notices(id, /answering again/)).toBe(1);
  });

  test('a server that stopped mid hand-back (a stale lease) does not block it; a live lease means "in progress"', async () => {
    const { id, ticketId, a } = await takenOver();
    await Conversation.updateOne({ _id: id }, { $set: { 'handoff.state': 'handing_back', 'teamSync.backTo': { state: 'ticket_open', by: null, notice: 'Back.' }, 'teamSync.lease': { owner: 'other', until: new Date(Date.now() + 60_000) } } });
    const busy = await release(ticketId, a);
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('HANDBACK_IN_PROGRESS');
    await Conversation.updateOne({ _id: id }, { $set: { 'teamSync.lease.until': new Date(Date.now() - 1) } });
    expect((await teamReplies.finishHandBack(new mongoose.Types.ObjectId(id))).complete).toBe(true);
    expect((await Conversation.findById(id).lean()).handoff.state).toBe('ticket_open');
  });

  test('concurrent hand-back attempts: one switch, one notice, a consistent end state', async () => {
    const { id, ticketId, a } = await takenOver();
    await reply(ticketId, a, 'Done from our side.');
    const rs = await Promise.all([release(ticketId, a), release(ticketId, a), release(ticketId, a), teamReplies.finishHandBack(new mongoose.Types.ObjectId(id))]);
    for (const r of rs.slice(0, 3)) expect([200, 409]).toContain(r.status);
    await release(ticketId, a);
    expect((await Conversation.findById(id).lean()).handoff.state).toBe('ticket_open');
    expect(await notices(id, /answering again/)).toBe(1);
    expect(await teamTexts(id)).toEqual(['Done from our side.']);
  });

  test('more than 2,000 replies: the catch-up pauses at its per-call bound and the next call finishes; there is no ceiling', async () => {
    const { id, ticketId } = await takenOver();
    const at = Date.now() + 1000;
    const total = teamReplies.PAGE_SIZE * teamReplies.MAX_PAGES + 70;
    await SupportTicket.updateOne({ _id: ticketId }, { $push: { messages: { $each: Array.from({ length: total }, (_, i) => ({ from: 'admin', text: `k${i}`, at: new Date(at + i) })) } } });
    const conv = await Conversation.findById(id).lean();
    const first = await teamReplies.catchUp(conv);
    expect(first).toEqual({ copied: teamReplies.PAGE_SIZE * teamReplies.MAX_PAGES, complete: false });
    const second = await teamReplies.catchUp(await Conversation.findById(id).lean());
    expect(second).toEqual({ copied: 70, complete: true });
    expect(await Message.countDocuments({ conversationId: id, role: 'team' })).toBe(total);
  });
});

describe('blocker 2: a message is appended to a ticket only while it is open, in one write', () => {
  test('the ticket is closed between the check and the append: nothing is appended, the person is told, the message is kept', async () => {
    const { h, id, ticketId, a } = await takenOver();
    const realFOU = SupportTicket.findOneAndUpdate.bind(SupportTicket);
    jest.spyOn(SupportTicket, 'findOneAndUpdate').mockImplementationOnce((...args) => ({
      lean: async () => { await setStatus(ticketId, a, 'closed'); return realFOU(...args).lean(); },
    }));
    const r = await say(h, id, 'Is my refund done?', 'b2-1');
    expect(r.status).toBe(200);
    expect(r.body.assistantMessage).toMatchObject({ kind: 'notice', action: 'ticket_closed', ticket: { reference: escalation.ticketRef(ticketId) } });
    expect(r.body.assistantMessage.text).toMatch(/did not reach the ZappyOne team/);
    expect(r.body.assistantMessage.text).not.toMatch(/was added/);
    expect(await ticketTexts(ticketId)).not.toContain('Is my refund done?');
    expect(await Message.countDocuments({ conversationId: id, role: 'user', text: 'Is my refund done?' })).toBe(1);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
  });

  test('racing sends against a close: whatever the order, "added" always means it is in the ticket and "closed" always means it is not', async () => {
    answerWith('The assistant answers once the ticket is resolved.');
    for (let i = 0; i < 6; i += 1) {
      const { h, id, ticketId, a } = await takenOver();
      const [r] = await Promise.all([say(h, id, `race ${i}`, `race-${i}`), setStatus(ticketId, a, 'resolved')]);
      expect(r.status).toBe(200);
      const inTicket = (await ticketTexts(ticketId)).includes(`race ${i}`);
      const added = /was added to ticket/.test(r.body.assistantMessage.text);
      expect(inTicket).toBe(added); // never told "added" unless it is there, never there unless told
      if (r.body.assistantMessage.action === 'ticket_closed') expect(inTicket).toBe(false);
      const t = await SupportTicket.findById(ticketId).lean();
      const mine = t.messages.find((m) => m.text === `race ${i}`);
      if (mine) expect(mine.key).toMatch(/^aimsg:/);
    }
  });

  test('the append is idempotent per key, scoped to the raiser, and never touches a closed ticket', async () => {
    const { person, ticketId, a, role } = await takenOver();
    const ctx = { role, sub: String(person._id) };
    const tid = new mongoose.Types.ObjectId(ticketId);
    const one = await escalation.appendToTicket(tid, ctx, 'once', { key: 'k-1' });
    const two = await escalation.appendToTicket(tid, ctx, 'once', { key: 'k-1' });
    expect(one).toMatchObject({ ok: true, duplicate: false });
    expect(two).toMatchObject({ ok: true, duplicate: true });
    expect((await ticketTexts(ticketId)).filter((x) => x === 'once')).toHaveLength(1);
    const stranger = await customer();
    expect(await escalation.appendToTicket(tid, { role: 'user', sub: String(stranger._id) }, 'not mine', { key: 'k-2' })).toMatchObject({ ok: false, reason: 'not_found' });
    await setStatus(ticketId, a, 'resolved');
    expect(await escalation.appendToTicket(tid, ctx, 'too late', { key: 'k-3' })).toMatchObject({ ok: false, reason: 'closed' });
    const texts = await ticketTexts(ticketId);
    expect(texts).not.toContain('not mine');
    expect(texts).not.toContain('too late');
  });

  test('a note on a ticket that closed meanwhile opens a new ticket instead of writing into the closed one', async () => {
    const c = await customer(); const h = auth(c._id);
    const id = (await request(app).post('/api/ai-support/conversations').set(h).send({})).body.conversation._id;
    const first = (await request(app).post(`/api/ai-support/conversations/${id}/escalate`).set(h).send({ category: 'order' })).body.ticket.id;
    const a = await admin();
    const realFOU = SupportTicket.findOneAndUpdate.bind(SupportTicket);
    jest.spyOn(SupportTicket, 'findOneAndUpdate').mockImplementationOnce((...args) => ({
      lean: async () => { await setStatus(first, a, 'closed'); return realFOU(...args).lean(); },
    }));
    const r = await request(app).post(`/api/ai-support/conversations/${id}/escalate`).set(h).send({ note: 'Still broken' });
    expect([200, 201]).toContain(r.status);
    expect(r.body.ticket.id).not.toBe(first);
    expect(await ticketTexts(first)).not.toContain('Still broken');
  });
});

describe('blocker 4: messages to the human team never need the AI', () => {
  const aiOff = () => { config.aiSupport.enabled = false; };

  test('AI off, no takeover: the model stays unavailable (never called, nothing held) and a ticket is offered', async () => {
    aiOff();
    const c = await customer(); const h = auth(c._id);
    expect((await request(app).get('/api/ai-support/status').set(h)).body.enabled).toBe(false);
    const id = (await request(app).post('/api/ai-support/conversations').set(h).send({})).body.conversation._id;
    const r = await say(h, id, 'Where is my booking?', 'b4-1');
    expect(r.status).toBe(200);
    expect(r.body.assistantMessage).toMatchObject({ kind: 'unavailable' });
    expect(r.body.assistantMessage.text).toMatch(/raise a ticket/i);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    expect(await budgetKeys()).toEqual([]);
  });

  test('AI off, team has the chat: the message goes to the open ticket; no model, no budget', async () => {
    const { h, id, ticketId } = await takenOver();
    aiOff();
    const r = await say(h, id, 'Any update on the repair?', 'b4-2');
    expect(r.status).toBe(200);
    expect(r.body.assistantMessage).toMatchObject({ kind: 'notice', ticket: { reused: true } });
    expect(r.body.assistantMessage.text).toMatch(/added to ticket/);
    expect(await ticketTexts(ticketId)).toContain('Any update on the repair?');
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    expect(await budgetKeys()).toEqual([]);
  });

  test('a team reply after the AI is switched off shows in the chat, and the person can answer it', async () => {
    const { h, id, ticketId, a } = await takenOver();
    aiOff();
    await reply(ticketId, a, 'We have booked a technician for tomorrow.');
    const v = await view(h, id);
    expect(v.body.messages.map((m) => m.text)).toContain('We have booked a technician for tomorrow.');
    expect(v.body.conversation.handoff).toMatchObject({ state: 'human_active', team: true });
    const r = await say(h, id, 'Thank you, 10am works.', 'b4-3');
    expect(r.body.assistantMessage.kind).toBe('notice');
    expect(await ticketTexts(ticketId)).toContain('Thank you, 10am works.');
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
  });

  test('AI on, team has the chat: still the team, never the model, nothing held', async () => {
    const { h, id, ticketId } = await takenOver();
    answerWith('never shown');
    const r = await say(h, id, 'hello team', 'b4-4');
    expect(r.body.assistantMessage.kind).toBe('notice');
    expect(await ticketTexts(ticketId)).toContain('hello team');
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    expect(await budgetKeys()).toEqual([]);
  });

  test('ticket closed while the chat is open (AI off): told plainly, offered the ticket and a new one, nothing written to the closed ticket', async () => {
    const { h, id, ticketId, a } = await takenOver();
    aiOff();
    await reply(ticketId, a, 'Resolved, thanks.', 'resolved');
    const r = await say(h, id, 'One more thing', 'b4-5');
    expect(r.status).toBe(200);
    expect(r.body.assistantMessage).toMatchObject({ kind: 'notice', action: 'ticket_closed', ticket: { id: String(ticketId) } });
    expect(r.body.conversation.handoff.state).toBe('none');
    expect(r.body.conversation.ticket.status).toBe('resolved');
    expect(await ticketTexts(ticketId)).not.toContain('One more thing');
    expect(await teamTexts(id)).toEqual(['Resolved, thanks.']);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
  });

  test('another account, or the same id under another role, cannot send into a taken-over chat; a body claiming a handoff changes nothing', async () => {
    const { person, id, ticketId } = await takenOver();
    const stranger = await customer();
    expect((await say(auth(stranger._id), id, 'let me in', 'b4-6')).status).toBe(404);
    expect((await say(auth(person._id, 'worker'), id, 'same id, other role', 'b4-7')).status).toBe(404);
    const forged = await request(app).post(`/api/ai-support/conversations/${id}/messages`).set(auth(stranger._id)).send({ text: 'x', handoff: { state: 'human_active' } });
    expect([400, 404]).toContain(forged.status);
    const texts = await ticketTexts(ticketId);
    expect(texts).not.toContain('let me in');
    expect(texts).not.toContain('same id, other role');
  });

  test('a ServicePro account\'s taken-over chat works with the AI off too, isolated from customers', async () => {
    const { h, id, ticketId } = await takenOver({ who: 'pro' });
    aiOff();
    const r = await say(h, id, 'Payout question for the team', 'b4-8');
    expect(r.body.assistantMessage.kind).toBe('notice');
    expect(await ticketTexts(ticketId)).toContain('Payout question for the team');
  });
});

describe('blocker 5: an interrupted send is recovered once, never lost and never doubled', () => {
  async function chat() {
    const c = await customer(); const h = auth(c._id);
    const id = (await request(app).post('/api/ai-support/conversations').set(h).send({})).body.conversation._id;
    return { c, h, id };
  }
  /** A person's message whose server stopped: saved, its turn in `state`, its lease already expired. */
  async function interrupted(conv, clientMessageId, state, extra = {}) {
    const c = await Conversation.findById(conv.id).lean();
    return Message.create({
      conversationId: c._id, owner: c.owner, role: 'user', kind: 'text', text: 'Where is my booking?', clientMessageId,
      turn: { state, owner: 'dead-instance', until: new Date(Date.now() - 1000), tries: 1, route: 'model', ...extra },
    });
  }
  const userCopies = (id, cmid) => Message.countDocuments({ conversationId: id, role: 'user', clientMessageId: cmid });
  const replies = async (id, cmid) => {
    const u = await Message.findOne({ conversationId: id, role: 'user', clientMessageId: cmid }).lean();
    return Message.find({ conversationId: id, replyTo: u._id }).lean();
  };

  test('saved, model not called yet, server stopped: the retry runs it once; the message is not duplicated', async () => {
    const p = await chat();
    await interrupted(p, 'b5-1', 'processing');
    answerWith('Your booking is confirmed.');
    const r = await say(p.h, p.id, 'Where is my booking?', 'b5-1');
    expect(r.status).toBe(200);
    expect(r.body.assistantMessage).toMatchObject({ kind: 'answer', text: 'Your booking is confirmed.' });
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(1);
    expect(await userCopies(p.id, 'b5-1')).toBe(1);
    expect(await replies(p.id, 'b5-1')).toHaveLength(1);
    expect((await Message.findOne({ clientMessageId: 'b5-1', conversationId: p.id }).lean()).turn).toMatchObject({ state: 'completed', tries: 2 });
  });

  test('model called, reply write fails: the stored answer is saved on retry WITHOUT asking the model again', async () => {
    const p = await chat();
    answerWith('Refunds take 5-7 days.');
    const real = Message.create.bind(Message);
    const spy = jest.spyOn(Message, 'create').mockImplementation((doc, ...rest) => (doc?.role === 'assistant' && doc.replyTo ? Promise.reject(new Error('db write failed')) : real(doc, ...rest)));
    const r1 = await say(p.h, p.id, 'How long do refunds take?', 'b5-2');
    expect(r1.status).toBe(500);
    const u = await Message.findOne({ conversationId: p.id, clientMessageId: 'b5-2' }).lean();
    expect(u.turn).toMatchObject({ state: 'answer_ready', result: { kind: 'answer', text: 'Refunds take 5-7 days.' } });
    spy.mockRestore();
    const r2 = await say(p.h, p.id, 'How long do refunds take?', 'b5-2');
    expect(r2.status).toBe(200);
    expect(r2.body.assistantMessage).toMatchObject({ kind: 'answer', text: 'Refunds take 5-7 days.' });
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(1);
    expect(await replies(p.id, 'b5-2')).toHaveLength(1);
  });

  test('server restarted during processing: opening the chat saves a stored answer, or marks the turn failed so a retry is offered', async () => {
    const p = await chat();
    await interrupted(p, 'b5-3a', 'answer_ready', { result: { kind: 'answer', text: 'Stored before the restart.', sources: [], toolsUsed: [] } });
    await interrupted(p, 'b5-3b', 'processing');
    const v = await view(p.h, p.id);
    expect(v.status).toBe(200);
    expect(v.body.messages.map((m) => m.text)).toContain('Stored before the restart.');
    const failed = v.body.messages.find((m) => m.clientMessageId === 'b5-3b');
    expect(failed.turn).toBe('failed');
    expect(v.body.messages.find((m) => m.clientMessageId === 'b5-3a').turn).toBe('completed');
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
  });

  test('a live lease returns pending, and starts no second run', async () => {
    const p = await chat();
    await interrupted(p, 'b5-4', 'processing', { until: new Date(Date.now() + 60_000), owner: 'alive' });
    const r = await say(p.h, p.id, 'Where is my booking?', 'b5-4');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ pending: true, replayed: true, assistantMessage: null });
    expect(r.body.userMessage.turn).toBe('processing');
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
  });

  test('two concurrent retries of the same expired turn: one run, one reply, one message', async () => {
    const p = await chat();
    await interrupted(p, 'b5-5', 'processing');
    answerWith('Only once.');
    const [r1, r2] = await Promise.all([say(p.h, p.id, 'Where is my booking?', 'b5-5'), say(p.h, p.id, 'Where is my booking?', 'b5-5')]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(provider.completeWithFallback).toHaveBeenCalledTimes(1);
    expect(await userCopies(p.id, 'b5-5')).toBe(1);
    expect(await replies(p.id, 'b5-5')).toHaveLength(1);
    expect([r1.body, r2.body].some((b) => b.assistantMessage?.text === 'Only once.')).toBe(true);
  });

  test('a failed turn can be retried safely, at most MAX_TRIES runs; then a clear 409 asks for a new message', async () => {
    const p = await chat();
    answerWith('Finally.');
    const realFind = Message.find.bind(Message);
    let fail = true;
    jest.spyOn(Message, 'find').mockImplementation((q, ...rest) => (fail && q?.kind ? { sort: () => ({ limit: () => ({ select: () => ({ lean: async () => { throw new Error('history read failed'); } }) }) }) } : realFind(q, ...rest)));
    const r1 = await say(p.h, p.id, 'hello', 'b5-6');
    expect(r1.status).toBe(500);
    expect((await Message.findOne({ conversationId: p.id, clientMessageId: 'b5-6' }).lean()).turn).toMatchObject({ state: 'failed', tries: 1 });
    const r2 = await say(p.h, p.id, 'hello', 'b5-6');
    expect(r2.status).toBe(500);
    const r3 = await say(p.h, p.id, 'hello', 'b5-6');
    expect(r3.status).toBe(500);
    const r4 = await say(p.h, p.id, 'hello', 'b5-6');
    expect(r4.status).toBe(409);
    expect(r4.body.code).toBe('TURN_FAILED');
    fail = false;
    expect(await userCopies(p.id, 'b5-6')).toBe(1);
    // A failed turn below the cap succeeds on retry.
    jest.spyOn(Message, 'find').mockRestore();
    await interrupted(p, 'b5-6b', 'failed', { until: null, owner: null });
    const ok = await say(p.h, p.id, 'Where is my booking?', 'b5-6b');
    expect(ok.body.assistantMessage.text).toBe('Finally.');
  });

  test('the team took the chat over during an interrupted send: the retry goes to the team; the stored AI answer is never shown', async () => {
    const { h, id, ticketId } = await takenOver();
    const c = await Conversation.findById(id).lean();
    await Message.create({
      conversationId: c._id, owner: c.owner, role: 'user', kind: 'text', text: 'Is the technician coming?', clientMessageId: 'b5-7',
      turn: { state: 'answer_ready', owner: 'dead', until: new Date(Date.now() - 1000), tries: 1, route: 'model', result: { kind: 'answer', text: 'AI answer from before the takeover.' } },
    });
    const r = await say(h, id, 'Is the technician coming?', 'b5-7');
    expect(r.status).toBe(200);
    expect(r.body.assistantMessage.kind).toBe('notice');
    expect(await ticketTexts(ticketId)).toContain('Is the technician coming?');
    expect(await Message.countDocuments({ conversationId: id, text: 'AI answer from before the takeover.' })).toBe(0);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    // A second retry adds nothing to the ticket again (keyed append).
    await say(h, id, 'Is the technician coming?', 'b5-7');
    expect((await ticketTexts(ticketId)).filter((x) => x === 'Is the technician coming?')).toHaveLength(1);
  });

  test('a stalled run overtaken by a recovery cannot complete the turn afterwards', async () => {
    const p = await chat();
    let releaseStalled;
    const stalled = new Promise((res) => { releaseStalled = res; });
    provider.completeWithFallback.mockImplementationOnce(async () => { await stalled; return { text: JSON.stringify({ type: 'answer', message: 'stale answer' }), model: 'mock' }; });
    const first = say(p.h, p.id, 'Where is my booking?', 'b5-8').then((r) => r); // .then starts the request now
    // Wait until the first run has saved the message, then let its lease (and its lock) lapse, as if it stalled.
    for (let i = 0; i < 100 && !(await Message.exists({ conversationId: p.id, clientMessageId: 'b5-8' })); i += 1) await new Promise((r) => setTimeout(r, 20));
    await Message.updateOne({ conversationId: p.id, clientMessageId: 'b5-8' }, { $set: { 'turn.until': new Date(Date.now() - 1) } });
    await Conversation.updateOne({ _id: p.id }, { $set: { busyUntil: null } });
    answerWith('fresh answer');
    const recovery = await say(p.h, p.id, 'Where is my booking?', 'b5-8');
    expect(recovery.body.assistantMessage.text).toBe('fresh answer');
    releaseStalled();
    const late = await first;
    expect(late.status).toBe(200);
    expect(late.body.pending).toBe(true); // it lost its lease: it did not save its answer
    const rs = await replies(p.id, 'b5-8');
    expect(rs.map((m) => m.text)).toEqual(['fresh answer']);
  });

  test('the view tells the app which messages are still being answered, so it keeps waiting until a final state', async () => {
    const p = await chat();
    await interrupted(p, 'b5-9', 'processing', { until: new Date(Date.now() + 60_000), owner: 'alive' });
    const v = await view(p.h, p.id);
    expect(v.body.messages.find((m) => m.clientMessageId === 'b5-9').turn).toBe('processing');
  });
});
