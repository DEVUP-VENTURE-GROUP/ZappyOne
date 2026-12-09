/**
 * Platform-wide daily budget for the ZappyOne Assistant: every account and every
 * server instance together, per UTC day. The per-account limits (limiter.js)
 * stop one person from using too much; this stops the platform as a whole.
 *
 * Reserve, then settle, in Redis, each step one Lua script (atomic):
 *   reserve  before the model is called: hold an estimate (MAX_MODEL_CALLS x
 *            AI_SUPPORT_BUDGET_CALL_TOKENS tokens, and its cost at the dearest
 *            configured price). Refused, with nothing held, when what is used plus
 *            what is held plus this estimate would pass a daily limit.
 *   settle   after the turn: release the hold and add what the turn really used
 *            (usage.js chargeOf: reported tokens, or the estimate where the
 *            provider reported none).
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
 * A turn already running when the limit is reached can finish: the limit can be
 * passed by at most what in-flight turns use beyond their estimates.
 *
 * Keys, all under the hash tag {aisup-global} so each script stays on one Redis
 * Cluster slot (the per-account keys use their own tags, so the two scripts
 * cannot be one):
 *   aisup:{aisup-global}:day:<UTC date>   hash usedTok resTok usedNano resNano turns expired refused
 *   aisup:{aisup-global}:hold:<UTC date>  zset hold id -> expiry (epoch ms)
 *   aisup:{aisup-global}:amt:<UTC date>   hash <id>:t <id>:n, each hold's estimate
 * all expire 3 days after their last write.
 */
const crypto = require('crypto');
const config = require('../../config');
const pricing = require('./pricing');
const limiter = require('./limiter');

const COMMAND_TIMEOUT_MS = 1500;
const MAX_MODEL_CALLS = 3; // orchestrator.MAX_MODEL_CALLS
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
local limT, limN = tonumber(ARGV[4]), tonumber(ARGV[5])
if limT > 0 and t[1] + t[2] + estT > limT then
  redis.call('HINCRBY', KEYS[1], 'refused', 1); touch()
  return { 'tokens', t[1], t[2], t[3], t[4] }
end
if limN > 0 and t[3] + t[4] + estN > limN then
  redis.call('HINCRBY', KEYS[1], 'refused', 1); touch()
  return { 'cost', t[1], t[2], t[3], t[4] }
end
redis.call('HINCRBY', KEYS[1], 'resTok', ARGV[2])
redis.call('HINCRBY', KEYS[1], 'resNano', ARGV[3])
redis.call('HINCRBY', KEYS[1], 'turns', 1)
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[7]), ARGV[1])
redis.call('HSET', KEYS[3], ARGV[1] .. ':t', ARGV[2])
redis.call('HSET', KEYS[3], ARGV[1] .. ':n', ARGV[3])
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

/** The estimate one turn holds: tokens, and nano-units at the dearest configured price (0 when no money limit). */
function estimate() {
  const l = limits();
  const tokens = MAX_MODEL_CALLS * l.callTokens;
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

/**
 * Hold one turn's estimate, or throw 503 AI_BUDGET_UNAVAILABLE / 429 AI_BUDGET_EXHAUSTED.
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
  if (outcome === 'tokens' || outcome === 'cost') throw Object.assign(exhausted(outcome), { day, totals });
  if (outcome !== 'ok' && outcome !== 'reused') throw unavailable('reply');
  return { id, day, outcome, estimate: est, totals, share: share(totals) };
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
  return {
    day, ...totals, turns: n('turns'), expiredHolds: n('expired'), refused: n('refused'),
    limits: { tokens: l.tokens || null, cost: l.cost || null, currency: pricing.currency(), warnPct: l.warnPct },
    share: share(totals),
  };
}

module.exports = { reserve, settle, status, configured, estimate, limits, share, utcDay, keysFor, TIMING, RESERVE, SETTLE, MAX_MODEL_CALLS, COMMAND_TIMEOUT_MS };
