/**
 * Platform-wide daily budget for the ZappyOne Assistant: every account and every
 * server instance together, per UTC day. The per-account limits (limiter.js)
 * stop one person from using too much; this stops the platform as a whole.
 *
 * Reserve per outbound request, then settle per turn, in Redis, each step one Lua
 * script (atomic across every server):
 *   reserve  before anything is saved for a turn: hold ONE request's estimate
 *            (AI_SUPPORT_BUDGET_CALL_TOKENS tokens, and its cost at the dearest
 *            configured price). This pays for the turn's first HTTP request.
 *   extend   before every further HTTP request of the same turn (a tool round
 *            trip, a fallback model, the retry without JSON mode): add one more
 *            request's estimate to the same hold, or refuse. The provider is
 *            never called for a request that holds nothing (attemptGate below,
 *            ai/provider.js completeWithFallback beforeAttempt).
 *   settle   after the turn: release the whole hold and add what the turn really
 *            used (usage.js chargeOf: reported tokens, or the estimate where the
 *            provider reported none).
 * A reserve or extend is refused, with nothing added, when what is used plus what
 * is held plus this estimate would pass a daily limit. The refusal says why:
 *   exhausted  settled spend alone leaves no room for one more request today
 *              (429 AI_BUDGET_EXHAUSTED: nothing will free up until 00:00 UTC)
 *   busy       the room left is held by requests in flight right now, and comes
 *              back as they settle (429 AI_BUDGET_BUSY: try again shortly)
 * A hold that is never settled (the process died mid-turn, or Redis failed at
 * settle time) expires after HOLD_MS and is then charged IN FULL at its estimate:
 * the budget can be over-counted, never under-counted.
 *
 * FAILS CLOSED like the limiter: Redis not ready, slow (1.5 s) or failing means
 * 503 AI_BUDGET_UNAVAILABLE and no model call. Raising a ticket never comes
 * here, so it keeps working. In production at least one limit must be set
 * (tokens or money); a money limit needs a price for every configured model
 * (pricing.js). Otherwise the assistant does not answer (budget not enforceable).
 *
 * Every HTTP request holds its estimate before it is sent, so the limit can be
 * passed only by what in-flight requests use BEYOND their per-request estimate
 * (a reply longer than AI_SUPPORT_BUDGET_CALL_TOKENS), never by an unheld request.
 *
 * Keys, all under the hash tag {aisup-global} so each script stays on one Redis
 * Cluster slot (the per-account keys use their own tags, so the two scripts
 * cannot be one):
 *   aisup:{aisup-global}:day:<UTC date>   hash usedTok resTok usedNano resNano turns attempts expired refused refusedBusy
 *   aisup:{aisup-global}:hold:<UTC date>  zset hold id -> expiry (epoch ms)
 *   aisup:{aisup-global}:amt:<UTC date>   hash <id>:t <id>:n, each hold's estimate
 * all expire 3 days after their last write.
 */
const crypto = require('crypto');
const config = require('../../config');
const pricing = require('./pricing');
const limiter = require('./limiter');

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
local function totals()
  local v = redis.call('HMGET', KEYS[1], 'usedTok', 'resTok', 'usedNano', 'resNano')
  return { num(v[1]), num(v[2]), num(v[3]), num(v[4]) }
end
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
redis.call('HINCRBY', KEYS[1], 'attempts', 1)
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[7]), ARGV[1])
redis.call('HSET', KEYS[3], ARGV[1] .. ':t', ARGV[2])
redis.call('HSET', KEYS[3], ARGV[1] .. ':n', ARGV[3])
touch()
return { 'ok', t[1], t[2] + estT, t[3], t[4] + estN }
`;

// One more HTTP request for a hold that exists (or, if it expired meanwhile, a new hold for it).
// ARGV: id, estTok, estNano, tokLimit, nanoLimit, now, holdMs, keyTtl
const EXTEND = `${COMMON}
local now = tonumber(ARGV[6])
purge(now)
local t = totals()
local estT, estN = tonumber(ARGV[2]), tonumber(ARGV[3])
local why = refusal(t, estT, estN, tonumber(ARGV[4]), tonumber(ARGV[5]))
if why then return refuse(why, t) end
redis.call('HINCRBY', KEYS[1], 'resTok', ARGV[2])
redis.call('HINCRBY', KEYS[1], 'resNano', ARGV[3])
redis.call('HINCRBY', KEYS[1], 'attempts', 1)
redis.call('HINCRBY', KEYS[3], ARGV[1] .. ':t', ARGV[2])
redis.call('HINCRBY', KEYS[3], ARGV[1] .. ':n', ARGV[3])
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[7]), ARGV[1])
touch()
return { 'ok', t[1], t[2] + estT, t[3], t[4] + estN }
`;

// ARGV: id, actualTok, actualNano, now, keyTtl
const SETTLE = `${COMMON}
purge(tonumber(ARGV[4]))
if not present(redis.call('ZSCORE', KEYS[2], ARGV[1])) then
  local t = totals()
  return { 'gone', t[1], t[2], t[3], t[4] }
end
local t0 = num(redis.call('HGET', KEYS[3], ARGV[1] .. ':t'))
local n0 = num(redis.call('HGET', KEYS[3], ARGV[1] .. ':n'))
redis.call('HINCRBY', KEYS[1], 'resTok', -t0)
redis.call('HINCRBY', KEYS[1], 'resNano', -n0)
redis.call('HINCRBY', KEYS[1], 'usedTok', ARGV[2])
redis.call('HINCRBY', KEYS[1], 'usedNano', ARGV[3])
redis.call('HDEL', KEYS[3], ARGV[1] .. ':t', ARGV[1] .. ':n')
redis.call('ZREM', KEYS[2], ARGV[1])
touch()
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
  return { tokens: Math.max(0, Math.floor(b.dailyTokens || 0)), cost: Math.max(0, Number(b.dailyCost) || 0), warnPct: b.warnPct || 80, callTokens: b.callTokens || 3000 };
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
  return { ok: true, reason: null };
}

/** The estimate one HTTP request holds: tokens, and nano-units at the dearest configured price (0 when no money limit). */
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

/**
 * Add one more HTTP request's estimate to a turn's hold, before that request is sent. Same refusals
 * as reserve(): the caller must not send the request when this throws. The hold keeps its own UTC day,
 * so a turn that crosses midnight settles where it started.
 */
async function extend(hold, now = Date.now()) {
  const c = configured();
  if (!c.ok) throw unavailable(c.reason);
  const est = estimate();
  const l = limits();
  const redis = client();
  let res;
  try {
    res = await withTimeout(redis.aisupBudgetExtend(...keysFor(hold.day), hold.id, String(est.tokens), String(est.nano), String(l.tokens), String(Math.round(l.cost * pricing.NANO)), String(now), String(TIMING.holdMs), String(KEY_TTL_S)));
  } catch (e) {
    throw e?.code === 'AI_BUDGET_UNAVAILABLE' ? e : unavailable('script');
  }
  if (!Array.isArray(res) || res.length !== 5 || res.slice(1).some((v) => !Number.isFinite(Number(v)))) throw unavailable('reply');
  const outcome = String(res[0]);
  const totals = totalsOf(res);
  const refused = refusalError(outcome, hold.day, totals);
  if (refused) throw refused;
  if (outcome !== 'ok') throw unavailable('reply');
  return { outcome, totals, share: share(totals) };
}

const attemptLimit = (max) => Object.assign(
  new Error('The assistant could not finish this answer. Please try again, or raise a ticket and the ZappyOne team will help.'),
  { status: 503, code: 'AI_ATTEMPT_LIMIT', max },
);

/**
 * The per-turn gate the provider calls before EVERY outbound HTTP request (ai/provider.js
 * completeWithFallback beforeAttempt). The turn's first request uses the hold reserve() made; each
 * later one extends it first, so no request is ever sent without its own reservation.
 * maxAttempts (AI_SUPPORT_MAX_ATTEMPTS_PER_TURN, 0 = off) caps the HTTP requests in one turn.
 * gate.sent counts the requests let through: 0 after the turn means nothing reached the provider.
 */
function attemptGate(hold, { maxAttempts = 0 } = {}) {
  const gate = { hold, reserved: hold ? 1 : 0, sent: 0, refusal: null };
  gate.beforeAttempt = async () => {
    if (maxAttempts && gate.sent >= maxAttempts) throw (gate.refusal = attemptLimit(maxAttempts));
    if (gate.sent >= gate.reserved) {
      try {
        await extend(hold);
      } catch (e) {
        gate.refusal = e;
        throw e;
      }
      gate.reserved += 1;
    }
    gate.sent += 1;
    return { attempt: gate.sent };
  };
  return gate;
}

/**
 * Release a hold and charge what the turn used: { tokens, nano }. Returns the day's totals and share,
 * or throws (503) when Redis cannot be reached; the hold then expires and is charged at its estimate.
 * 'gone' means the hold had already expired (and was charged at its estimate) or was settled before.
 */
async function settle(hold, { tokens = 0, nano = 0 } = {}, now = Date.now()) {
  const redis = client();
  let res;
  try {
    res = await withTimeout(redis.aisupBudgetSettle(...keysFor(hold.day), hold.id, String(Math.max(0, Math.round(tokens))), String(Math.max(0, Math.round(nano))), String(now), String(KEY_TTL_S)));
  } catch (e) {
    throw e?.code === 'AI_BUDGET_UNAVAILABLE' ? e : unavailable('script');
  }
  if (!Array.isArray(res) || res.length !== 5) throw unavailable('reply');
  const totals = totalsOf(res);
  return { outcome: String(res[0]), day: hold.day, totals, share: share(totals) };
}

/** Today's (or a given UTC day's) budget for the admin view. Throws 503 when Redis cannot be read. */
async function status(day = utcDay(Date.now())) {
  const redis = client();
  let h;
  try { h = await withTimeout(redis.hgetall(keysFor(day)[0])); } catch (e) { throw e?.code === 'AI_BUDGET_UNAVAILABLE' ? e : unavailable('script'); }
  const n = (k) => Number(h?.[k] || 0);
  const totals = { usedTokens: n('usedTok'), heldTokens: n('resTok'), usedNano: n('usedNano'), heldNano: n('resNano') };
  const l = limits();
  const st = standing(totals);
  return {
    day, ...totals, turns: n('turns'), attempts: n('attempts'), expiredHolds: n('expired'), refused: n('refused'), refusedBusy: n('refusedBusy'),
    limits: { tokens: l.tokens || null, cost: l.cost || null, currency: pricing.currency(), warnPct: l.warnPct },
    // share counts in-flight holds too; settledShare is what is spent for good. state: open | busy | spent.
    share: share(totals), settledShare: settledShare(totals), state: st.state,
    remainingTokens: st.remainingTokens, remainingNano: st.remainingNano,
  };
}

module.exports = {
  reserve, extend, attemptGate, settle, status, configured, estimate, limits, share, settledShare, standing, utcDay, keysFor,
  TIMING, RESERVE, EXTEND, SETTLE, COMMAND_TIMEOUT_MS,
};
