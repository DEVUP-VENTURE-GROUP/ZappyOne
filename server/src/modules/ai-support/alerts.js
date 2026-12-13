/**
 * Ops alerts for the assistant, through the existing admin to-do alerts
 * (admin/ops-alerts): no new alerting system.
 *
 * No storms: every alert has a stable key, so ops-alerts keeps ONE open alert per
 * key across all servers (a repeat updates it), and this process sends a given
 * key at most once per THROTTLE_MS, so a burst of failures is one database write,
 * not thousands. Day-scoped keys (budget) give one alert per UTC day.
 *
 * Alerts carry counts, codes and days: never message text, keys or headers.
 * Raising never throws and never delays the person's reply (fire and forget).
 */
const config = require('../../config');
const logger = require('../../core/logger');

const THROTTLE_MS = 10 * 60 * 1000;
const WINDOW_MS = 10 * 60 * 1000;
const last = new Map();
const failures = [];

function raise(key, { title, body = '', data = null, urgent = false }) {
  const now = Date.now();
  if ((last.get(key) || 0) > now - THROTTLE_MS) return null; // throttled: this process sent it recently
  last.set(key, now);
  // Returned so tests can wait for it; callers do not (fire and forget).
  return Promise.resolve()
    .then(() => require('../admin/ops-alerts').raise({ type: 'ai_support', title, body, data, urgent, key }))
    .catch((e) => { logger.warn({ err: e?.message, key }, '[ai-support] ops alert failed'); return null; });
}

/** The assistant's own circuit breaker opened: its model calls are resting. */
function breakerOpen(service) {
  return raise('ai-support:breaker-open', {
    title: 'AI assistant: model calls paused after repeated failures',
    body: 'The assistant\'s circuit breaker opened after 5 failures in a row. People are told it is unavailable and can raise a ticket. It retries on its own after 30 seconds.',
    data: { service }, urgent: true,
  });
}

/** One failed assistant turn; at AI_SUPPORT_FAILURE_ALERT failures within 10 minutes, an alert. */
function turnFailed(code) {
  const now = Date.now();
  failures.push(now);
  while (failures.length && failures[0] < now - WINDOW_MS) failures.shift();
  const limit = config.aiSupport?.failureAlert || 5;
  if (failures.length < limit) return null;
  return raise('ai-support:provider-failures', {
    title: `AI assistant: ${failures.length} failed answers in 10 minutes`,
    body: 'The model provider is failing or timing out. People are offered a retry and a ticket.',
    data: { failures: failures.length, lastCode: code || null }, urgent: false,
  });
}

/**
 * Settled and held shares of the day's tightest limit, from budget totals ({ usedTokens, heldTokens, ... }).
 * A bare number is taken as an already-settled share (older callers and tests).
 */
function shares(totals) {
  if (totals === null || totals === undefined) return null;
  if (typeof totals === 'number') return { settled: totals, held: 0 };
  const budget = require('./budget');
  const all = budget.share(totals);
  if (all === null) return null;
  const settled = budget.settledShare(totals);
  return { settled, held: Math.max(0, all - settled) };
}
const pctOf = (x) => Math.floor(x * 100 + 1e-9); // + epsilon: 0.95 - 0.85 is 0.0999… in floating point

/**
 * After a budget step: warn once a day's SETTLED spend passes warnPct, alert once settled spend uses it up.
 * Holds of requests in flight are reported next to it, never counted as spent: they come back as they settle.
 */
function budgetShare(day, totals, warnPct) {
  const s = shares(totals);
  if (!s) return null;
  if (s.settled >= 1) return budgetExhausted(day, null, totals);
  if (s.settled * 100 >= warnPct) {
    return raise(`ai-support:budget-warn:${day}`, {
      title: `AI assistant: ${pctOf(s.settled)}% of today's budget spent`,
      body: `The platform-wide daily AI budget (UTC ${day}) has passed ${warnPct}% in settled spend${s.held ? `; another ${pctOf(s.held)}% is held by requests in flight and is released as they finish` : ''}. When settled spend reaches 100% the assistant stops answering until 00:00 UTC; tickets keep working.`,
      data: { day, percent: pctOf(s.settled), settledPercent: pctOf(s.settled), heldPercent: pctOf(s.held) },
    });
  }
  return null;
}

/** Settled spend leaves no room for another request today (not merely held by requests in flight). */
function budgetExhausted(day, limit = null, totals = null) {
  const s = shares(totals);
  return raise(`ai-support:budget-exhausted:${day}`, {
    title: 'AI assistant: today\'s budget is used up',
    body: `The platform-wide daily AI budget (UTC ${day}) is spent: settled spend leaves no room for another request. The assistant is not answering until 00:00 UTC; people can still raise tickets. Raise AI_SUPPORT_GLOBAL_DAILY_TOKENS or AI_SUPPORT_GLOBAL_DAILY_COST only with approval.`,
    data: { day, limit, ...(s ? { settledPercent: pctOf(s.settled), heldPercent: pctOf(s.held) } : {}) }, urgent: true,
  });
}

/** Requests were refused because in-flight requests hold the rest of today's budget. Temporary: not "used up". */
function budgetBusy(day, totals = null) {
  const s = shares(totals);
  return raise(`ai-support:budget-busy:${day}`, {
    title: 'AI assistant: requests refused while the rest of today\'s budget is held',
    body: `Some questions (UTC ${day}) were refused because requests in flight hold what is left of the daily AI budget. This is temporary: the holds are released as those requests finish, and the assistant answers again. It is not used up${s ? ` (settled ${pctOf(s.settled)}%, held ${pctOf(s.held)}%)` : ''}.`,
    data: { day, ...(s ? { settledPercent: pctOf(s.settled), heldPercent: pctOf(s.held) } : {}) }, urgent: false,
  });
}

/** Limits or accounting could not be enforced or recorded: redis, settle, usage_record, limiter. */
function accountingFailure(what, reason = null) {
  return raise(`ai-support:accounting:${what}`, {
    title: `AI assistant: ${{ redis: 'budget unavailable (Redis)', settle: 'budget could not be settled', usage_record: 'usage could not be recorded', limiter: 'per-account limits unavailable (Redis)', limiter_release: 'an unused per-account turn could not be given back', reservation_overrun: 'a request used more than its held maximum' }[what] || what}`,
    body: {
      settle: 'Answers continue. An unsettled hold is charged at its full estimate when it expires, so the budget is over-counted, never under-counted.',
      usage_record: 'Answers continue. Usage rows for some requests were not saved; the budget itself was settled.',
      limiter_release: 'Answers continue. A refused message still counts against that person\'s per-account limit (over-counted, never under-counted); a retry of the same message reuses it.',
      reservation_overrun: 'Answers continue. The provider billed beyond the request\'s computed maximum (a hidden prompt, or max_tokens not honoured). The excess is counted against the daily limit; check the provider-side spending limit and AI_SUPPORT_MODEL_LIMITS.',
    }[what] || 'The assistant is not answering (it fails closed). People can still raise tickets.',
    data: { what, reason: reason ? String(reason).slice(0, 80) : null }, urgent: what === 'redis' || what === 'limiter',
  });
}

/** The budget cannot be enforced as configured (no limit in production, or prices missing for a money limit). */
function budgetMisconfigured(reason) {
  return raise('ai-support:budget-config', {
    title: 'AI assistant is on but its daily budget cannot be enforced',
    body: 'The assistant will not answer until the budget is fixed: set AI_SUPPORT_GLOBAL_DAILY_TOKENS and/or AI_SUPPORT_GLOBAL_DAILY_COST (with AI_SUPPORT_PRICING for every model).',
    data: { reason: String(reason || '').slice(0, 120) }, urgent: true,
  });
}

/**
 * At start-up: in production the assistant is off unless AI_SUPPORT_ENABLED=true. When it is on,
 * the team is told (once, until marked done), so a switch-on that nobody approved is noticed.
 */
function startupCheck() {
  try {
    if (config.env !== 'production') return null;
    if (config.aiSupport?.switchInvalid) {
      logger.warn('[ai-support] AI_SUPPORT_ENABLED is not true/false/1/0: the assistant is OFF');
      return raise('ai-support:switch-invalid', {
        title: 'AI assistant: AI_SUPPORT_ENABLED has an unrecognised value, so it is off',
        body: 'Only true or 1 switch the assistant on, and false or 0 off. Any other value keeps it off. Fix the value if the assistant was meant to be on.',
      });
    }
    if (!config.aiSupport?.enabled) return null;
    const budget = require('./budget');
    const c = budget.configured();
    const l = budget.limits();
    const raised = raise('ai-support:enabled-in-production', {
      title: 'AI assistant is switched ON in production',
      body: 'AI_SUPPORT_ENABLED=true is set on this server. If this was not approved, set it to false and restart. Mark this done once confirmed.',
      data: { models: (config.aiSupport.models || []).length, dailyTokens: l.tokens || null, dailyCost: l.cost || null, budgetOk: c.ok },
      urgent: !c.ok,
    });
    const misconfigured = c.ok ? null : budgetMisconfigured(c.reason);
    return Promise.all([raised, misconfigured]);
  } catch (e) {
    logger.warn({ err: e?.message }, '[ai-support] start-up check failed');
    return null;
  }
}

/** For tests: forget throttles and the failure window. */
function reset() { last.clear(); failures.length = 0; }

module.exports = { raise, breakerOpen, turnFailed, budgetShare, budgetExhausted, budgetBusy, accountingFailure, budgetMisconfigured, startupCheck, reset, THROTTLE_MS };
