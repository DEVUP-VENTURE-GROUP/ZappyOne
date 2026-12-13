// The ZappyOne Assistant has its own circuit breaker ('openrouter:ai-support'); ZappyLens and admin AI keep
// the shared 'openrouter' one, exactly as before. Each feature is driven through its real entry point
// (orchestrator.answerTurn, ai/chat.service.chat, lens/openrouter.service.analyzeImage) against a MOCKED fetch
// that tells them apart by the X-Title each one sends: no request leaves the process.
jest.mock('../src/modules/ai-support/knowledge', () => ({ retrieve: async () => [] }));
// No database here: ops alerts raised by failing turns (ai-support/alerts) go nowhere.
jest.mock('../src/modules/admin/ops-alerts', () => ({ raise: jest.fn(async () => null) }));

const config = require('../src/config');
const breaker = require('../src/core/resilience/breaker');
const { answerTurn, BREAKER_KEY } = require('../src/modules/ai-support/orchestrator');
const chat = require('../src/modules/ai/chat.service');
const { analyzeImage } = require('../src/modules/lens/openrouter.service');

const realFetch = global.fetch;
const FEATURE = { 'ZappyOne Assistant': 'assistant', 'ZappyOne admin': 'admin', 'Zappy ZappyLens': 'lens' };
const reply = (code, content) => ({
  status: code, ok: code < 400,
  json: async () => (code < 400 ? { model: 'm', choices: [{ message: { content } }] } : { error: { message: 'x' } }),
  text: async () => 'x',
});
const ANSWER = { assistant: JSON.stringify({ type: 'answer', message: 'Refunds go back to the original payment method.', sources: [] }), admin: 'admin answer', lens: JSON.stringify({ issue: 'leak', services: [] }) };

let down; let calls;
beforeEach(() => {
  breaker.reset('openrouter'); breaker.reset(BREAKER_KEY);
  Object.assign(config.ai, { apiKey: 'test-key-not-real', textModels: ['m'] });
  Object.assign(config.aiSupport, { enabled: true, models: ['m'], turnBudgetMs: 18000 });
  config.lens.apiKey = 'test-key-not-real';
  down = new Set(); calls = { assistant: 0, admin: 0, lens: 0 };
  // A feature listed in `down` gets a 503 (an outage); the others get a normal answer.
  global.fetch = jest.fn(async (url, init) => {
    const f = FEATURE[init.headers['X-Title']];
    if (!f) throw new Error(`unexpected caller ${init.headers['X-Title']}`);
    calls[f] += 1;
    return down.has(f) ? reply(503) : reply(200, ANSWER[f]);
  });
});
afterAll(() => { global.fetch = realFetch; breaker.reset('openrouter'); breaker.reset(BREAKER_KEY); });

const ask = () => answerTurn({ ctx: { role: 'user', sub: '64b000000000000000000001' }, text: 'how do refunds work?', history: [], audience: 'customer' });
const scan = () => analyzeImage({ imageUrls: ['https://example.com/a.jpg'], catalog: [], model: 'vision' });
const open = (key) => breaker.stateOf(key).openUntil > Date.now();

test('each feature goes through its own breaker name: the assistant its own, Lens and admin AI the shared one', async () => {
  const spy = jest.spyOn(breaker, 'fetchVia');
  await ask(); await chat.chat([{ role: 'user', content: 'q' }]); await scan();
  expect(spy.mock.calls.map((c) => [FEATURE[c[2].headers['X-Title']], c[0]])).toEqual([
    ['assistant', 'openrouter:ai-support'], ['admin', 'openrouter'], ['lens', 'openrouter'],
  ]);
  spy.mockRestore();
});

test('an assistant outage rests only the assistant: Lens and admin AI keep answering', async () => {
  down.add('assistant');
  for (let i = 0; i < 5; i += 1) expect((await ask()).kind).toBe('unavailable');
  expect(open(BREAKER_KEY)).toBe(true);
  expect(open('openrouter')).toBe(false);
  // The assistant now fails fast, with no network call, and says so (retryable), exactly as before.
  const before = calls.assistant;
  const resting = await ask();
  expect(resting).toMatchObject({ kind: 'unavailable', retryable: true });
  expect(calls.assistant).toBe(before);
  // Lens and admin AI are untouched.
  await expect(scan()).resolves.toMatchObject({ parsed: { issue: 'leak' } });
  await expect(chat.chat([{ role: 'user', content: 'q' }])).resolves.toEqual({ text: 'admin answer', model: 'm' });
});

test('a Lens outage rests Lens and admin AI together (unchanged), never the assistant', async () => {
  down.add('lens');
  await expect(scan()).rejects.toBeTruthy();   // three attempts, each counted by the shared breaker
  await expect(scan()).rejects.toBeTruthy();
  expect(open('openrouter')).toBe(true);
  expect(open(BREAKER_KEY)).toBe(false);
  // Existing behaviour kept: admin AI shares Lens's breaker, so it fails fast without a call.
  const adminBefore = calls.admin;
  await expect(chat.chat([{ role: 'user', content: 'q' }])).resolves.toBeNull();
  expect(calls.admin).toBe(adminBefore);
  // The assistant still reaches its model and answers.
  const r = await ask();
  expect(r.kind).toBe('answer');
  expect(calls.assistant).toBe(1);
});

test('an admin AI outage does not rest the assistant either', async () => {
  down.add('admin');
  for (let i = 0; i < 5; i += 1) await chat.chat([{ role: 'user', content: 'q' }]);
  expect(open('openrouter')).toBe(true);
  expect((await ask()).kind).toBe('answer');
});

test('the assistant\'s breaker recovers on its own: after the cool-down one success closes it', async () => {
  down.add('assistant');
  for (let i = 0; i < 5; i += 1) await ask();
  expect(open(BREAKER_KEY)).toBe(true);
  down.delete('assistant');
  const s = breaker.stateOf(BREAKER_KEY);
  jest.spyOn(Date, 'now').mockReturnValue(s.openUntil + 1);
  try {
    expect((await ask()).kind).toBe('answer');
  } finally { Date.now.mockRestore(); }
  expect(breaker.stateOf(BREAKER_KEY)).toEqual({ fails: 0, openUntil: 0 });
});

test('when the assistant\'s breaker opens, ops gets an alert (throttled), and Lens failures raise none', async () => {
  const alerts = require('../src/modules/ai-support/alerts');
  alerts.reset();
  const spy = jest.spyOn(alerts, 'breakerOpen').mockReturnValue(null);
  try {
    down.add('lens');
    await scan().catch(() => {}); await scan().catch(() => {});
    expect(spy).not.toHaveBeenCalled();
    down.add('assistant');
    for (let i = 0; i < 6; i += 1) await ask();
    expect(spy).toHaveBeenCalledWith(BREAKER_KEY);
  } finally { spy.mockRestore(); }
});
