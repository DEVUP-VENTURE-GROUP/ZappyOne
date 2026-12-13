// The websites reuse the app's assistant API: one backend, and the signed-in token decides whose
// conversations are seen. A customer (user) and the three ServicePro roles (worker, shop, event_partner)
// each get their own conversations, in their own audience, and nobody else's: not by id, not by sending
// the same id under another role, not by putting an owner or audience in the body. Real app and an
// in-memory MongoDB, with the AI MODEL MOCKED (completeWithFallback): no request reaches a provider.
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
let app; let User; let Worker; let Conversation; let Usage;
let n = 0;
const saved = { ...config.aiSupport, budget: { ...config.aiSupport.budget } };

beforeAll(async () => {
  await startMongo();
  app = require('../src/app')();
  User = require('../src/modules/user/user.model');
  Worker = require('../src/modules/worker/worker.model');
  Conversation = require('../src/modules/ai-support/conversation.model');
  Usage = require('../src/modules/ai-support/usage.model');
});
afterAll(async () => { Object.assign(config.aiSupport, saved); await stopMongo(); });
beforeEach(async () => {
  provider.completeWithFallback.mockReset();
  provider.completeWithFallback.mockImplementation(async () => { throw new Error('the model must not be called here'); });
  Object.assign(config.aiSupport, { ...saved, enabled: true, budget: { ...saved.budget, dailyTokens: 2_000_000, dailyCost: 0 } });
  config.env = 'test';
  require('../src/modules/ai-support/limiter').deps.isReady = () => true;
  await require('../src/config/redis').redis.flushall();
});

const { signAccessToken } = require('../src/modules/auth/token.service');
const auth = (id, role) => ({ Authorization: `Bearer ${signAccessToken({ sub: String(id), role })}`, 'X-Forwarded-For': `10.7.${Math.floor(n / 250)}.${(n++) % 250}` });
const api = '/api/ai-support';

/** One signed-in account per role. Shop and event-partner tokens carry the account id; no profile is read. */
async function accounts() {
  n += 1;
  const user = await User.create({ name: `Neha Rao ${n}`, phone: `74${String(n).padStart(8, '0')}` });
  const worker = await Worker.create({ name: `Arjun Das ${n}`, phone: `75${String(n).padStart(8, '0')}` });
  return {
    user: { id: user._id, role: 'user', audience: 'customer' },
    worker: { id: worker._id, role: 'worker', audience: 'servicepro' },
    shop: { id: new mongoose.Types.ObjectId(), role: 'shop', audience: 'servicepro' },
    event_partner: { id: new mongoose.Types.ObjectId(), role: 'event_partner', audience: 'servicepro' },
  };
}
const open = async (a, body = {}) => (await request(app).post(`${api}/conversations`).set(auth(a.id, a.role)).send(body)).body.conversation;
const ROLES = ['user', 'worker', 'shop', 'event_partner'];

describe('each website context sees only its own conversations', () => {
  test('every role starts in its own audience, and its list holds only its own conversation', async () => {
    const acc = await accounts();
    const ids = {};
    for (const r of ROLES) {
      const c = await open(acc[r]);
      expect(c.audience).toBe(acc[r].audience);
      ids[r] = String(c._id);
    }
    for (const r of ROLES) {
      const res = await request(app).get(`${api}/conversations`).set(auth(acc[r].id, acc[r].role));
      expect(res.status).toBe(200);
      expect(res.body.conversations.map((c) => String(c._id))).toEqual([ids[r]]);
    }
  });

  test('another role\'s conversation is not found: read, send and escalate all 404, and nothing is written', async () => {
    const acc = await accounts();
    const owned = {};
    for (const r of ROLES) owned[r] = String((await open(acc[r]))._id);
    for (const r of ROLES) {
      for (const other of ROLES.filter((x) => x !== r)) {
        const h = auth(acc[other].id, acc[other].role);
        expect((await request(app).get(`${api}/conversations/${owned[r]}`).set(h)).status).toBe(404);
        expect((await request(app).post(`${api}/conversations/${owned[r]}/messages`).set(h).send({ text: 'hello' })).status).toBe(404);
        expect((await request(app).post(`${api}/conversations/${owned[r]}/escalate`).set(h).send({ category: 'other' })).status).toBe(404);
      }
    }
    const Message = require('../src/modules/ai-support/message.model');
    expect(await Message.countDocuments({ conversationId: { $in: Object.values(owned) }, role: 'user' })).toBe(0);
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
  });

  test('the same account id under another role is a different person: the role is part of ownership', async () => {
    const acc = await accounts();
    const shared = new mongoose.Types.ObjectId(); // one id, signed as a shop and as an event partner
    const asShop = { id: shared, role: 'shop' };
    const asPartner = { id: shared, role: 'event_partner' };
    const c = await open(asShop);
    expect((await request(app).get(`${api}/conversations/${c._id}`).set(auth(shared, 'event_partner'))).status).toBe(404);
    expect((await request(app).get(`${api}/conversations`).set(auth(shared, 'event_partner'))).body.conversations).toEqual([]);
    expect((await open(asPartner)).audience).toBe('servicepro');
    // A worker's id signed as a customer does not reach the worker's conversation either.
    const w = await open(acc.worker);
    expect((await request(app).get(`${api}/conversations/${w._id}`).set(auth(acc.worker.id, 'user'))).status).toBe(404);
  });

  test('an owner or audience in the request body is ignored: the token decides', async () => {
    const acc = await accounts();
    const c = await open(acc.worker, { owner: { kind: 'user', id: String(acc.user.id) }, audience: 'customer' });
    expect(c.audience).toBe('servicepro');
    const row = await Conversation.findById(c._id).lean();
    expect(row.owner).toMatchObject({ kind: 'worker' });
    expect(String(row.owner.id)).toBe(String(acc.worker.id));
    expect((await request(app).get(`${api}/conversations/${c._id}`).set(auth(acc.user.id, 'user'))).status).toBe(404);
  });

  test('admins and unknown roles cannot use the person-facing assistant API', async () => {
    const adminRes = await request(app).get(`${api}/conversations`).set({ Authorization: `Bearer ${await adminToken('support')}` });
    expect([401, 403]).toContain(adminRes.status);
    const odd = await request(app).get(`${api}/status`).set(auth(new mongoose.Types.ObjectId(), 'driver'));
    expect([401, 403]).toContain(odd.status);
    expect((await request(app).get(`${api}/status`)).status).toBe(401);
  });

  test('each role gets suggestions for its own side only', async () => {
    const acc = await accounts();
    const custom = (await request(app).get(`${api}/status`).set(auth(acc.user.id, 'user'))).body;
    const pro = (await request(app).get(`${api}/status`).set(auth(acc.worker.id, 'worker'))).body;
    expect(custom.isAI).toBe(true);
    expect(custom.suggestions).not.toEqual(pro.suggestions);
    expect(custom.suggestions.some((s) => /verification/i.test(s))).toBe(false);
  });
});

describe('switched off: the websites show it as unavailable and no AI request is made', () => {
  test('status says off, and a message is saved with an unavailable reply without calling the model or metering', async () => {
    config.aiSupport.enabled = false;
    const acc = await accounts();
    for (const r of ['user', 'worker']) {
      const h = auth(acc[r].id, acc[r].role);
      expect((await request(app).get(`${api}/status`).set(h)).body.enabled).toBe(false);
      const c = await open(acc[r]);
      const sent = await request(app).post(`${api}/conversations/${c._id}/messages`).set(h).send({ text: 'Where is my refund?' });
      expect(sent.status).toBe(200);
      expect(sent.body.assistantMessage.kind).toBe('unavailable');
    }
    expect(provider.completeWithFallback).not.toHaveBeenCalled();
    expect(await Usage.countDocuments({})).toBe(0);
    const redis = require('../src/config/redis').redis;
    expect(await redis.keys('*aisup*')).toEqual([]); // no account turn and no budget hold was taken
  });
});
