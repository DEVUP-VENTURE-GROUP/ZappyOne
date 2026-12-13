/**
 * Platform-wide daily budget for the ZappyOne Assistant: every account and every
 * server instance together, per UTC day. The per-account limits (limiter.js)
 * stop one person from using too much; this stops the platform as a whole.
 *
 * Every outbound provider request holds ITS OWN MAXIMUM before it is sent, in
 * Redis, each step one Lua script (atomic across every server):
 *   reserve  before anything is saved for a turn: an admission hold of
 *            AI_SUPPORT_BUDGET_CALL_TOKENS (and its cost at the dearest configured
 *            price). It refuses a turn that could not even start, and is credit the
 *            turn's first request draws on.
 *   extend   before EVERY HTTP request (the first, each tool round trip, each
 *            fallback model, the retry without JSON mode; attemptGate below): the
 *            request's maximum = a conservative bound on its input tokens, computed
 *            from the messages actually being sent (request-bound.js: system
 *            instructions, history, the person's message, tool results), plus its
 *            max_tokens. max_tokens is CLAMPED to what the room left can pay for (at
 *            this model's configured prices); if not even AI_SUPPORT_MIN_OUTPUT_TOKENS
 *            fits, the history is dropped and it is tried once more, then refused, and
 *            the request is not sent. The turn's unused credit counts towards it.
 *   settle   after the turn: release the whole hold and charge what each request
 *            used, NEVER more than that request held (usage.js chargeOf). Anything a
 *            provider bills beyond what was held is recorded as an overrun (overTok,
 *            overNano), alerted, and counted against the limit from then on.
 * A refusal says why:
 *   exhausted  settled spend alone leaves no room for the smallest request
 *              (429 AI_BUDGET_EXHAUSTED: nothing will free up until 00:00 UTC)
 *   busy       the room left is held by requests in flight right now, and comes
 *              back as they settle (429 AI_BUDGET_BUSY: try again shortly)
 * A hold that is never settled (the process died mid-turn, or Redis failed at
 * settle time) expires after HOLD_MS and is then charged IN FULL: the budget can be
 * over-counted, never under-counted. The admin snapshot (status) purges expired
 * holds first, so it never shows them as still held.
 *
 * What the cap guarantees: requests reach the provider only with their maximum
 * held, and the held maxima of everything in flight plus everything settled stay
 * within the limit. It is as good as request-bound.js's bound and the provider
 * honouring max_tokens: tokens a provider adds that are not in the request, or
 * spends beyond max_tokens, are not seen beforehand. Set a spending limit on the
 * provider key as well (runbook).
 *
 * FAILS CLOSED like the limiter: Redis not ready, slow (1.5 s) or failing means
 * 503 AI_BUDGET_UNAVAILABLE and no model call. Raising a ticket never comes
 * here, so it keeps working. In production at least one limit must be set
 * (tokens or money); a money limit needs a price for every configured model
 * (pricing.js). Otherwise the assistant does not answer (budget not enforceable).
 *
 * Keys, all under the hash tag {aisup-global} so each script stays on one Redis
 * Cluster slot (the per-account keys use their own tags, so the two scripts
 * cannot be one):
 *   aisup:{aisup-global}:day:<UTC date>   hash usedTok resTok usedNano resNano overTok overNano turns attempts expired refused refusedBusy
 *   aisup:{aisup-global}:hold:<UTC date>  zset hold id -> expiry (epoch ms)
 *   aisup:{aisup-global}:amt:<UTC date>   hash <id>:t <id>:n, each hold's amount
 * all expire 3 days after their last write.
 */
const crypto = require('crypto');
const config = require('../../config');
const pricing = require('./pricing');
const limiter = require('./limiter');
const { inputBound, modelLimits } = require('./request-bound');

const COMMAND_TIMEOUT_MS = 1500;
const KEY_TTL_S = 3 * 86400;
/** How long a hold lives before it is charged at its estimate. Mutable only for tests. */
const TIMING = { holdMs: 120_000 };

// Purges expired holds (charged at their estimate), then returns the four totals.
// A missing value is false in Redis and may be a null userdata in test doubles: num() and present() accept both.
const COMMON = `
local function num(x) return tonumber(x) or 0 end
local function present(x) return x ~= nil and x ~= false and type(x) ~= 'userdata' end
local function purge(now)
  local dead = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now)
  for _, id in ipairs(dead) do
    local t = num(redis.call('HGET', KEYS[3], id .. ':t'))
    local n = num(redis.call('HGET', KEYS[3], id .. ':n'))
    redis.call('HINCRBY', KEYS[1], 'resTok', -t)
    redis.call('HINCRBY', KEYS[1], 'resNano', -n)
    redis.call('HINCRBY', KEYS[1], 'usedTok', t)
    redis.call('HINCRBY', KEYS[1], 'usedNano', n)
    redis.call('HINCRBY', KEYS[1], 'expired', 1)
    redis.call('HDEL', KEYS[3], id .. ':t', id .. ':n')
    redis.call('ZREM', KEYS[2], id)
  end
end
-- used counts overruns too (tokens billed beyond a hold): they are spent, and the limit sees them.
local function totals()
  local v = redis.call('HMGET', KEYS[1], 'usedTok', 'resTok', 'usedNano', 'resNano', 'overTok', 'overNano')
  return { num(v[1]) + num(v[5]), num(v[2]), num(v[3]) + num(v[6]), num(v[4]) }
end
local function int(x) return string.format('%.0f', x) end
local function touch()
  for i = 1, 3 do redis.call('EXPIRE', KEYS[i], ARGV[#ARGV]) end
end
-- nil when the estimate fits; otherwise why not. 'tokens'/'cost': settled spend alone leaves no room
-- (exhausted for the day); 'tokens_held'/'cost_held': the room is held by requests in flight (busy).
local function refusal(t, estT, estN, limT, limN)
  if limT > 0 and t[1] + t[2] + estT > limT then
    if t[1] + estT > limT then return 'tokens' end
    return 'tokens_held'
  end
  if limN > 0 and t[3] + t[4] + estN > limN then
    if t[3] + estN > limN then return 'cost' end
    return 'cost_held'
  end
  return nil
end
local function refuse(why, t)
  redis.call('HINCRBY', KEYS[1], 'refused', 1)
  if string.find(why, '_held') then redis.call('HINCRBY', KEYS[1], 'refusedBusy', 1) end
  touch()
  return { why, t[1], t[2], t[3], t[4] }
end
`;

// ARGV: id, estTok, estNano, tokLimit, nanoLimit, now, holdMs, keyTtl
const RESERVE = `${COMMON}
local now = tonumber(ARGV[6])
purge(now)
local t = totals()
if present(redis.call('ZSCORE', KEYS[2], ARGV[1])) then
  touch()
  return { 'reused', t[1], t[2], t[3], t[4] }
end
local estT, estN = tonumber(ARGV[2]), tonumber(ARGV[3])
local why = refusal(t, estT, estN, tonumber(ARGV[4]), tonumber(ARGV[5]))
if why then return refuse(why, t) end
redis.call('HINCRBY', KEYS[1], 'resTok', ARGV[2])
redis.call('HINCRBY', KEYS[1], 'resNano', ARGV[3])
redis.call('HINCRBY', KEYS[1], 'turns', 1)
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[7]), ARGV[1])
redis.call('HSET', KEYS[3], ARGV[1] .. ':t', ARGV[2])
redis.call('HSET', KEYS[3], ARGV[1] .. ':n', ARGV[3])
touch()
return { 'ok', t[1], t[2] + estT, t[3], t[4] + estN }
`;

// One provider request's maximum, for a hold that exists (or, if it expired meanwhile, a new hold for it).
// The request's input bound is fixed; its output (max_tokens) is clamped to the room left, at this model's
// prices. creditT/creditN: this turn's held but not yet committed amount, which counts as its own room.
// ARGV: id, inTok, wantOut, minOut, inNanoPerTok, outNanoPerTok, creditTok, creditNano, tokLimit, nanoLimit, now, holdMs, keyTtl
// Reply: { 'ok', used, held, usedNano, heldNano, out, addTok, addNano } or a 5-element refusal.
const EXTEND = `${COMMON}
local now = tonumber(ARGV[11])
purge(now)
local t = totals()
local inT, want, minOut = tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local pin, pout = tonumber(ARGV[5]), tonumber(ARGV[6])
local cT, cN = tonumber(ARGV[7]), tonumber(ARGV[8])
local limT, limN = tonumber(ARGV[9]), tonumber(ARGV[10])
local inN = inT * pin
local others = { t[1], t[2] - cT, t[3], t[4] - cN }
local why = refusal(others, inT + minOut, inN + minOut * pout, limT, limN)
if why then return refuse(why, t) end
local out = want
if limT > 0 then out = math.min(out, limT - others[1] - others[2] - inT) end
if limN > 0 and pout > 0 then out = math.min(out, math.floor((limN - others[3] - others[4] - inN) / pout)) end
local addT = math.max(0, inT + out - cT)
local addN = math.max(0, inN + out * pout - cN)
redis.call('HINCRBY', KEYS[1], 'resTok', int(addT))
redis.call('HINCRBY', KEYS[1], 'resNano', int(addN))
redis.call('HINCRBY', KEYS[1], 'attempts', 1)
redis.call('HINCRBY', KEYS[3], ARGV[1] .. ':t', int(addT))
redis.call('HINCRBY', KEYS[3], ARGV[1] .. ':n', int(addN))
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[12]), ARGV[1])
touch()
return { 'ok', t[1], t[2] + addT, t[3], t[4] + addN, out, addT, addN }
`;

// Charge the hold never more than it held; what was billed beyond it (per request, from usage.js, or the turn's
// total above its hold) is an overrun, counted separately and still against the limit.
// ARGV: id, chargeTok, chargeNano, overTok, overNano, now, keyTtl
const SETTLE = `${COMMON}
purge(tonumber(ARGV[6]))
if tonumber(ARGV[4]) > 0 then redis.call('HINCRBY', KEYS[1], 'overTok', ARGV[4]) end
if tonumber(ARGV[5]) > 0 then redis.call('HINCRBY', KEYS[1], 'overNano', ARGV[5]) end
if not present(redis.call('ZSCORE', KEYS[2], ARGV[1])) then
  touch()
  local t = totals()
  return { 'gone', t[1], t[2], t[3], t[4] }
end
local t0 = num(redis.call('HGET', KEYS[3], ARGV[1] .. ':t'))
local n0 = num(redis.call('HGET', KEYS[3], ARGV[1] .. ':n'))
redis.call('HINCRBY', KEYS[1], 'resTok', -t0)
redis.call('HINCRBY', KEYS[1], 'resNano', -n0)
local ct, cn = tonumber(ARGV[2]), tonumber(ARGV[3])
redis.call('HINCRBY', KEYS[1], 'usedTok', int(math.min(ct, t0)))
redis.call('HINCRBY', KEYS[1], 'usedNano', int(math.min(cn, n0)))
-- A charge above the hold is never dropped: it is an overrun too (over-counted, never under-counted).
if ct > t0 then redis.call('HINCRBY', KEYS[1], 'overTok', int(ct - t0)) end
if cn > n0 then redis.call('HINCRBY', KEYS[1], 'overNano', int(cn - n0)) end
redis.call('HDEL', KEYS[3], ARGV[1] .. ':t', ARGV[1] .. ':n')
redis.call('ZREM', KEYS[2], ARGV[1])
touch()
local t = totals()
return { 'ok', t[1], t[2], t[3], t[4] }
`;

// Charge expired holds in full, then report: the admin snapshot never shows a dead hold as held.
// ARGV: now, keyTtl
const RECONCILE = `${COMMON}
purge(tonumber(ARGV[1]))
local t = totals()
return { 'ok', t[1], t[2], t[3], t[4] }
`;

/** The UTC date, so the platform day resets at 00:00 UTC (05:30 in India). */
const utcDay = (now) => new Date(now).toISOString().slice(0, 10);

const keysFor = (day) => {
  const tag = 'aisup:{aisup-global}';
  return [`${tag}:day:${day}`, `${tag}:hold:${day}`, `${tag}:amt:${day}`];
};

const unavailable = (reason) => Object.assign(
  new Error('The assistant is unavailable right now. You can still raise a ticket and the ZappyOne team will help.'),
  { status: 503, code: 'AI_BUDGET_UNAVAILABLE', reason },
);
const exhausted = (which) => Object.assign(
  new Error('The assistant has reached its limit for today. You can raise a ticket and the ZappyOne team will help.'),
  { status: 429, code: 'AI_BUDGET_EXHAUSTED', limit: which },
);
// The rest of today's budget is held by requests in flight; it comes back as they settle.
const busy = (which) => Object.assign(
  new Error('The assistant is very busy right now. Please try again in a minute, or raise a ticket and the ZappyOne team will help.'),
  { status: 429, code: 'AI_BUDGET_BUSY', limit: which, retryAfterMs: 30_000 },
);
// day and totals are for the alerts only: not enumerable, so the error handler never sends the platform's figures to a customer.
const internal = (e, day, totals) => Object.defineProperties(e, { day: { value: day, enumerable: false }, totals: { value: totals, enumerable: false } });

/** A refusal from either script, as the error the person and the alerts see. */
function refusalError(outcome, day, totals) {
  if (outcome === 'tokens' || outcome === 'cost') return internal(exhausted(outcome), day, totals);
  if (outcome === 'tokens_held' || outcome === 'cost_held') return internal(busy(outcome.replace('_held', '')), day, totals);
  return null;
}

const limits = () => {
  const b = config.aiSupport?.budget || {};
  return {
    tokens: Math.max(0, Math.floor(b.dailyTokens || 0)), cost: Math.max(0, Number(b.dailyCost) || 0), warnPct: b.warnPct || 80,
    callTokens: b.callTokens || 3000, minOutputTokens: b.minOutputTokens || 256, maxTokens: config.aiSupport?.maxTokens || 700,
  };
};

/**
 * Whether the budget can be enforced with the current configuration:
 *   { ok, reason } where reason is one of no_limit_in_production, pricing: <why>.
 */
function configured() {
  const l = limits();
  const prod = config.env === 'production';
  if (!l.tokens && !l.cost && prod) return { ok: false, reason: 'no_limit_in_production' };
  if (l.cost) {
    const p = pricing.check(config.aiSupport.models || []);
    if (!p.ok) return { ok: false, reason: `pricing: ${p.reason}` };
  }
  const m = modelLimits(config.aiSupport?.modelLimits || '');
  if (m.error) return { ok: false, reason: `model_limits: ${m.error}` };
  return { ok: true, reason: null };
}

/** The turn's admission hold: tokens, and nano-units at the dearest configured price (0 when no money limit). */
function estimate() {
  const l = limits();
  const tokens = l.callTokens;
  if (!l.cost) return { tokens, nano: 0 };
  const per = pricing.maxTokenNano(config.aiSupport.models || []);
  if (per === null) throw unavailable('pricing');
  return { tokens, nano: tokens * per };
}

function withTimeout(promise) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(unavailable('timeout')), COMMAND_TIMEOUT_MS); }),
  ]).finally(() => clearTimeout(timer));
}

function client() {
  let redis;
  try { redis = limiter.deps.client(); } catch { throw unavailable('redis'); }
  if (!limiter.deps.isReady(redis)) throw unavailable('redis');
  if (typeof redis.aisupBudgetReserve !== 'function') redis.defineCommand('aisupBudgetReserve', { numberOfKeys: 3, lua: RESERVE });
  if (typeof redis.aisupBudgetSettle !== 'function') redis.defineCommand('aisupBudgetSettle', { numberOfKeys: 3, lua: SETTLE });
  if (typeof redis.aisupBudgetExtend !== 'function') redis.defineCommand('aisupBudgetExtend', { numberOfKeys: 3, lua: EXTEND });
  if (typeof redis.aisupBudgetReconcile !== 'function') redis.defineCommand('aisupBudgetReconcile', { numberOfKeys: 3, lua: RECONCILE });
  return redis;
}

const totalsOf = (res) => ({ usedTokens: Number(res[1]), heldTokens: Number(res[2]), usedNano: Number(res[3]), heldNano: Number(res[4]) });

/** Share of the tightest limit already used or held, 0..1+ (null when no limit is set). */
function share(t) {
  const l = limits();
  const parts = [];
  if (l.tokens) parts.push((t.usedTokens + t.heldTokens) / l.tokens);
  if (l.cost) parts.push((t.usedNano + t.heldNano) / (l.cost * pricing.NANO));
  return parts.length ? Math.max(...parts) : null;
}

/** Share of the tightest limit SETTLED (spent for good today), without what in-flight requests hold. */
function settledShare(t) {
  return share({ usedTokens: t.usedTokens, heldTokens: 0, usedNano: t.usedNano, heldNano: 0 });
}

/**
 * Where the day stands, keeping settled spend apart from in-flight holds:
 *   spent      settled spend alone leaves no room for one more request: nothing frees up until 00:00 UTC
 *   busy       requests in flight hold the room that is left; it comes back as they settle
 *   open       at least one more request fits
 * remaining: tokens / nano-units still spendable now (limit - used - held), null for a limit that is off.
 */
function standing(t) {
  const l = limits();
  const est = { tokens: l.callTokens, nano: 0 };
  try { est.nano = estimate().nano; } catch { /* unpriced: the money check below reads 0 */ }
  const limNano = l.cost ? Math.round(l.cost * pricing.NANO) : 0;
  const spent = (l.tokens && t.usedTokens + est.tokens > l.tokens) || (limNano && t.usedNano + est.nano > limNano);
  const full = (l.tokens && t.usedTokens + t.heldTokens + est.tokens > l.tokens) || (limNano && t.usedNano + t.heldNano + est.nano > limNano);
  return {
    state: spent ? 'spent' : full ? 'busy' : 'open',
    remainingTokens: l.tokens ? Math.max(0, l.tokens - t.usedTokens - t.heldTokens) : null,
    remainingNano: limNano ? Math.max(0, limNano - t.usedNano - t.heldNano) : null,
  };
}

/**
 * Hold the estimate for a turn's FIRST request, or throw 503 AI_BUDGET_UNAVAILABLE /
 * 429 AI_BUDGET_EXHAUSTED / 429 AI_BUDGET_BUSY. Every later request of the turn calls extend().
 * The hold id is the message's (conversation + clientMessageId), so a retry of the same
 * message finds its hold ('reused') instead of holding twice.
 * Returns { id, day, outcome, estimate, totals, share }.
 */
async function reserve({ conversationId, clientMessageId, now = Date.now() } = {}) {
  const c = configured();
  if (!c.ok) throw unavailable(c.reason);
  const est = estimate();
  const l = limits();
  const day = utcDay(now);
  const id = `${conversationId || 'none'}:${clientMessageId || `once-${crypto.randomUUID()}`}`;
  const redis = client();
  let res;
  try {
    res = await withTimeout(redis.aisupBudgetReserve(...keysFor(day), id, String(est.tokens), String(est.nano), String(l.tokens), String(Math.round(l.cost * pricing.NANO)), String(now), String(TIMING.holdMs), String(KEY_TTL_S)));
  } catch (e) {
    throw e?.code === 'AI_BUDGET_UNAVAILABLE' ? e : unavailable('script');
  }
  if (!Array.isArray(res) || res.length !== 5 || res.slice(1).some((v) => !Number.isFinite(Number(v)))) throw unavailable('reply');
  const outcome = String(res[0]);
  const totals = totalsOf(res);
  const refused = refusalError(outcome, day, totals);
  if (refused) throw refused;
  if (outcome !== 'ok' && outcome !== 'reused') throw unavailable('reply');
  return { id, day, outcome, estimate: est, totals, share: share(totals) };
}

/** Nano-units per input and output token for this model (0 and 0 when there is no money limit), rounded up. */
function ratesOf(model) {
  if (!limits().cost) return { pin: 0, pout: 0 };
  const p = pricing.priceOf(model);
  if (!p) throw unavailable('pricing');
  return { pin: Math.ceil(p.input * 1000), pout: Math.ceil(p.output * 1000) };
}

/**
 * Hold one provider request's maximum, before it is sent: `inputTokens` (its bound) plus as many output
 * tokens as fit, up to `wantOut`, never fewer than `minOut`. `credit` is this turn's held, uncommitted
 * amount ({ tokens, nano }), which counts as its own room. Same refusals as reserve(): the caller must not
 * send the request when this throws. The hold keeps its own UTC day, so a turn that crosses midnight
 * settles where it started. Returns { out, added: { tokens, nano }, rates, totals, share }.
 */
async function extend(hold, { inputTokens, wantOut, minOut, model, credit = { tokens: 0, nano: 0 } }, now = Date.now()) {
  const c = configured();
  if (!c.ok) throw unavailable(c.reason);
  const l = limits();
  const rates = ratesOf(model);
  const redis = client();
  let res;
  try {
    res = await withTimeout(redis.aisupBudgetExtend(...keysFor(hold.day), hold.id, String(inputTokens), String(wantOut), String(minOut), String(rates.pin), String(rates.pout),
      String(Math.max(0, Math.round(credit.tokens))), String(Math.max(0, Math.round(credit.nano))), String(l.tokens), String(Math.round(l.cost * pricing.NANO)),
      String(now), String(TIMING.holdMs), String(KEY_TTL_S)));
  } catch (e) {
    throw e?.code === 'AI_BUDGET_UNAVAILABLE' ? e : unavailable('script');
  }
  if (!Array.isArray(res) || (res.length !== 5 && res.length !== 8) || res.slice(1).some((v) => !Number.isFinite(Number(v)))) throw unavailable('reply');
  const outcome = String(res[0]);
  const totals = totalsOf(res);
  const refused = refusalError(outcome, hold.day, totals);
  if (refused) throw refused;
  if (outcome !== 'ok' || res.length !== 8 || Number(res[5]) < minOut) throw unavailable('reply');
  return { out: Number(res[5]), added: { tokens: Number(res[6]), nano: Number(res[7]) }, rates, totals, share: share(totals) };
}

const attemptLimit = (max) => Object.assign(
  new Error('The assistant could not finish this answer. Please try again, or raise a ticket and the ZappyOne team will help.'),
  { status: 503, code: 'AI_ATTEMPT_LIMIT', max },
);
const tooLarge = () => Object.assign(
  new Error('That conversation is too long for the assistant to read in one go. Start a new conversation, or raise a ticket and the ZappyOne team will help.'),
  { status: 503, code: 'AI_REQUEST_TOO_LARGE' },
);
const ROOM_REFUSALS = ['AI_BUDGET_EXHAUSTED', 'AI_BUDGET_BUSY'];

/**
 * The request as it will be sent, fitted to the model's configured context window (dropping trimmable
 * history, oldest first) and its output cap. Throws AI_REQUEST_TOO_LARGE when even that does not fit.
 * Returns { messages, inputTokens, wantOut, minOut }.
 */
function fit(model, messages, { json, maxTokens, trimmable }) {
  const l = limits();
  const m = modelLimits(config.aiSupport?.modelLimits || '').limits.get(model) || {};
  let wantOut = Math.min(maxTokens || l.maxTokens, m.maxOutputTokens || Infinity);
  const minOut = Math.min(l.minOutputTokens, wantOut);
  let msgs = messages;
  let inputTokens = inputBound(msgs, { json });
  if (m.contextTokens) {
    const drop = trimmable ? msgs.filter((x) => trimmable.has(x)) : [];
    for (let i = 0; inputTokens + minOut > m.contextTokens && i < drop.length; i += 1) {
      msgs = msgs.filter((x) => x !== drop[i]);
      inputTokens = inputBound(msgs, { json });
    }
    if (inputTokens + minOut > m.contextTokens) throw tooLarge();
    wantOut = Math.min(wantOut, m.contextTokens - inputTokens);
  }
  return { messages: msgs, inputTokens, wantOut, minOut };
}

/** Hold this fitted request's maximum, drawing on the turn's credit first. Returns the grant. */
async function holdRequest(gate, model, plan) {
  const r = await extend(gate.hold, { inputTokens: plan.inputTokens, wantOut: plan.wantOut, minOut: plan.minOut, model, credit: gate.credit });
  const tokens = plan.inputTokens + r.out;
  const nano = plan.inputTokens * r.rates.pin + r.out * r.rates.pout;
  gate.credit = { tokens: Math.max(0, gate.credit.tokens + r.added.tokens - tokens), nano: Math.max(0, gate.credit.nano + r.added.nano - nano) };
  return { out: r.out, messages: plan.messages, reserved: { tokens, nano, input: plan.inputTokens, output: r.out, model } };
}

/** Fit, then hold; when the room left is too small, drop the history and try once more. */
async function grantFor(gate, { model, messages = [], json = false, maxTokens }) {
  const plan = fit(model, messages, { json, maxTokens, trimmable: gate.trimmable });
  try {
    return await holdRequest(gate, model, plan);
  } catch (e) {
    const trimmable = gate.trimmable && plan.messages.some((x) => gate.trimmable.has(x));
    if (!ROOM_REFUSALS.includes(e.code) || !trimmable) throw e;
    const lean = fit(model, plan.messages.filter((x) => !gate.trimmable.has(x)), { json, maxTokens, trimmable: null });
    return holdRequest(gate, model, lean);
  }
}

/**
 * The per-turn gate the provider awaits before EVERY outbound HTTP request (ai/provider.js
 * completeWithFallback beforeAttempt): it holds that request's maximum (grantFor) and returns the
 * max_tokens and messages to send it with, and what was held (`reserved`, kept on the attempt so
 * settlement never charges more). The turn's admission hold is credit for the first request.
 * `gate.trimmable` (a Set of message objects, set by the orchestrator) is history that may be dropped.
 * maxAttempts (AI_SUPPORT_MAX_ATTEMPTS_PER_TURN, 0 = off) caps the HTTP requests in one turn.
 * gate.sent counts the requests let through: 0 after the turn means nothing reached the provider.
 */
function attemptGate(hold, { maxAttempts = 0 } = {}) {
  const admitted = hold?.outcome === 'ok' ? hold.estimate : { tokens: 0, nano: 0 };
  const gate = { hold, sent: 0, refusal: null, trimmable: null, last: null, credit: { tokens: admitted.tokens, nano: admitted.nano } };
  gate.beforeAttempt = async (request = {}) => {
    try {
      if (maxAttempts && gate.sent >= maxAttempts) throw attemptLimit(maxAttempts);
      const grant = await grantFor(gate, request);
      gate.sent += 1;
      gate.last = grant.reserved;
      return { attempt: gate.sent, maxTokens: grant.out, messages: grant.messages, reserved: grant.reserved };
    } catch (e) {
      gate.refusal = e;
      throw e;
    }
  };
  return gate;
}

/**
 * Release a hold and charge what the turn used: { tokens, nano }. Returns the day's totals and share,
 * or throws (503) when Redis cannot be reached; the hold then expires and is charged at its estimate.
 * 'gone' means the hold had already expired (and was charged at its estimate) or was settled before.
 */
async function settle(hold, { tokens = 0, nano = 0, overTokens = 0, overNano = 0 } = {}, now = Date.now()) {
  const redis = client();
  const n = (v) => String(Math.max(0, Math.round(v || 0)));
  let res;
  try {
    res = await withTimeout(redis.aisupBudgetSettle(...keysFor(hold.day), hold.id, n(tokens), n(nano), n(overTokens), n(overNano), String(now), String(KEY_TTL_S)));
  } catch (e) {
    throw e?.code === 'AI_BUDGET_UNAVAILABLE' ? e : unavailable('script');
  }
  if (!Array.isArray(res) || res.length !== 5) throw unavailable('reply');
  const totals = totalsOf(res);
  return { outcome: String(res[0]), day: hold.day, totals, share: share(totals) };
}

/** Today's (or a given UTC day's) budget for the admin view. Throws 503 when Redis cannot be read. */
async function status(day = utcDay(Date.now()), now = Date.now()) {
  const redis = client();
  let h;
  try {
    // Expired holds are charged first, so the snapshot never shows a dead hold as held (today only: older days have none left to settle).
    if (day === utcDay(now)) await withTimeout(redis.aisupBudgetReconcile(...keysFor(day), String(now), String(KEY_TTL_S)));
    h = await withTimeout(redis.hgetall(keysFor(day)[0]));
  } catch (e) { throw e?.code === 'AI_BUDGET_UNAVAILABLE' ? e : unavailable('script'); }
  const n = (k) => Number(h?.[k] || 0);
  // used includes overruns (billed beyond a hold), exactly as the scripts count them against the limit.
  const totals = { usedTokens: n('usedTok') + n('overTok'), heldTokens: n('resTok'), usedNano: n('usedNano') + n('overNano'), heldNano: n('resNano') };
  const l = limits();
  const st = standing(totals);
  return {
    day, ...totals, overrunTokens: n('overTok'), overrunNano: n('overNano'), turns: n('turns'), attempts: n('attempts'), expiredHolds: n('expired'), refused: n('refused'), refusedBusy: n('refusedBusy'),
    limits: { tokens: l.tokens || null, cost: l.cost || null, currency: pricing.currency(), warnPct: l.warnPct },
    // share counts in-flight holds too; settledShare is what is spent for good. state: open | busy | spent.
    share: share(totals), settledShare: settledShare(totals), state: st.state,
    remainingTokens: st.remainingTokens, remainingNano: st.remainingNano,
  };
}

module.exports = {
  reserve, extend, attemptGate, settle, status, configured, estimate, limits, share, settledShare, standing, utcDay, keysFor,
  TIMING, RESERVE, EXTEND, SETTLE, RECONCILE, COMMAND_TIMEOUT_MS, fit,
};
