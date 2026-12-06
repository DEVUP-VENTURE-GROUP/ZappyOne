/**
 * Limits for AI generation, which costs money per call. Unlike the shared
 * rate limiter (middlewares/rateLimit, which lets requests through when Redis
 * is down), this FAILS CLOSED: if the reservation cannot be made, no model is
 * called and the person is told the assistant is unavailable
 * (503 AI_LIMITER_UNAVAILABLE). Raising a ticket never goes through here, so it
 * keeps working when Redis does not.
 *
 * One Lua script makes the whole reservation atomically (Redis runs a script
 * start to finish with nothing in between):
 *   1. If this message already holds a reservation, return 'reused' and charge
 *      nothing. This is how a retry after a timeout is resolved: if the first
 *      attempt's script ran late, the retry finds its marker.
 *   2. Otherwise refuse, WITHOUT incrementing anything, when the per-minute or
 *      the per-day counter is already at its limit.
 *   3. Otherwise increment both counters (each with its expiry) and write the
 *      reservation marker.
 *
 * Keys, all under one hash tag per account so the script stays valid on a
 * Redis Cluster:
 *   aisup:{<role>:<id>}:min:<epoch-minute>                      expires after 2 minutes
 *   aisup:{<role>:<id>}:day:<IST date>                          expires after 2 days
 *   aisup:{<role>:<id>}:res:<conversation>:<clientMessageId>    expires after 1 day
 *
 * The caller reserves only AFTER the conversation lock is held and only when
 * the model will really be called, so an idempotent replay, a request refused
 * as busy, a safety triage and a handed-over conversation never reach here.
 *
 * What a reservation means: one model turn for that message. The user message
 * is saved before the model is called, and a saved message turns every later
 * retry into a replay, so a reservation pays for at most one model turn.
 * A message sent without a clientMessageId gets a one-off id and cannot be
 * deduplicated.
 */
const crypto = require('crypto');
const config = require('../../config');

const COMMAND_TIMEOUT_MS = 1500;
/** Expiry of each key, in seconds. Mutable only so tests can watch a key expire. */
const TTL = { minute: 120, day: 2 * 86400, reservation: 86400 };

const SCRIPT = `
local held = redis.call('GET', KEYS[1])
if held then
  return {'reused', tonumber(redis.call('GET', KEYS[2]) or '0'), tonumber(redis.call('GET', KEYS[3]) or '0')}
end
local m = tonumber(redis.call('GET', KEYS[2]) or '0')
local d = tonumber(redis.call('GET', KEYS[3]) or '0')
if m == nil or d == nil then return redis.error_reply('AISUP_BAD_COUNTER') end
if m >= tonumber(ARGV[1]) then return {'minute', m, d} end
if d >= tonumber(ARGV[2]) then return {'day', m, d} end
m = redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], ARGV[3])
d = redis.call('INCR', KEYS[3])
redis.call('EXPIRE', KEYS[3], ARGV[4])
redis.call('SET', KEYS[1], '1', 'EX', ARGV[5])
return {'ok', m, d}
`;

/**
 * Seams, so tests can point the limiter at an isolated Redis (a real local
 * instance, or the in-process mock standing in for a connected one) without
 * touching the shared client, whose status also switches the app-wide limiter on.
 * isReady: ioredis reports 'ready' only once connected and past its ready check.
 */
const deps = {
  client: () => require('../../config/redis').redis,
  isReady: (redis) => Boolean(redis) && redis.status === 'ready',
};

const unavailable = () => Object.assign(
  new Error('The assistant is unavailable right now. You can still raise a ticket and the ZappyOne team will help.'),
  { status: 503, code: 'AI_LIMITER_UNAVAILABLE' },
);

/** The date in India, so "per day" resets at Indian midnight. */
const istDate = (now) => new Date(now + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

const keysFor = (ctx, { conversationId, clientMessageId, now }) => {
  const tag = `aisup:{${ctx.role}:${ctx.sub}}`;
  return {
    reservation: `${tag}:res:${conversationId}:${clientMessageId}`,
    minute: `${tag}:min:${Math.floor(now / 60000)}`,
    day: `${tag}:day:${istDate(now)}`,
  };
};

function withTimeout(promise) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(unavailable()), COMMAND_TIMEOUT_MS); }),
  ]).finally(() => clearTimeout(timer));
}

function scriptOn(redis) {
  if (typeof redis.aisupReserve !== 'function') redis.defineCommand('aisupReserve', { numberOfKeys: 3, lua: SCRIPT });
  return redis.aisupReserve.bind(redis);
}

/**
 * Reserve one model turn for this message, or throw:
 *   503 AI_LIMITER_UNAVAILABLE  Redis not ready, the script failed or did not answer in time
 *   429 AI_RATE_LIMITED         per-minute limit reached (retryAfterMs attached); nothing counted
 *   429 AI_DAILY_LIMIT          daily limit reached; nothing counted
 * Returns { outcome: 'ok' | 'reused', perMinute, perDay }.
 *
 * On a 503 caused by a timeout the script may still run later. Retrying with
 * the same clientMessageId then finds the reservation ('reused') instead of
 * paying again.
 */
async function reserveTurn(ctx, { conversationId, clientMessageId, now = Date.now() } = {}) {
  let redis;
  try { redis = deps.client(); } catch { throw unavailable(); }
  if (!deps.isReady(redis)) throw unavailable();

  const k = keysFor(ctx, { conversationId: String(conversationId || 'none'), clientMessageId: clientMessageId || `once-${crypto.randomUUID()}`, now });
  const perMinute = config.aiSupport.perMinute || 12;
  const perDayLimit = config.aiSupport.dailyLimit || 150;
  let res;
  try {
    res = await withTimeout(scriptOn(redis)(k.reservation, k.minute, k.day, perMinute, perDayLimit, TTL.minute, TTL.day, TTL.reservation));
  } catch {
    throw unavailable();
  }
  if (!Array.isArray(res) || res.length !== 3) throw unavailable();
  const [outcome, m, d] = [String(res[0]), Number(res[1]), Number(res[2])];
  if (!Number.isFinite(m) || !Number.isFinite(d)) throw unavailable();
  if (outcome === 'ok' || outcome === 'reused') return { outcome, perMinute: m, perDay: d };
  if (outcome === 'minute') {
    throw Object.assign(new Error('You are sending messages very quickly. Please wait a moment.'), {
      status: 429, code: 'AI_RATE_LIMITED', retryAfterMs: 60000 - (now % 60000),
    });
  }
  if (outcome === 'day') {
    throw Object.assign(new Error('You have sent a lot of messages today. Please raise a ticket or try again tomorrow.'), {
      status: 429, code: 'AI_DAILY_LIMIT',
    });
  }
  throw unavailable();
}

/** Whether a reservation can be attempted right now (for /status; reserveTurn still checks every time). */
function ready() {
  try { return deps.isReady(deps.client()); } catch { return false; }
}

module.exports = { reserveTurn, ready, istDate, keysFor, deps, TTL, SCRIPT, COMMAND_TIMEOUT_MS };
