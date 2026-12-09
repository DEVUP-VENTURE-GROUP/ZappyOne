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

/** After a budget step: warn once a day passes warnPct, alert once it is used up. */
function budgetShare(day, share, warnPct) {
  if (share === null || share === undefined) return null;
  if (share >= 1) return budgetExhausted(day);
  if (share * 100 >= warnPct) {
    return raise(`ai-support:budget-warn:${day}`, {
      title: `AI assistant: ${Math.floor(share * 100)}% of today's budget used`,
      body: `The platform-wide daily AI budget (UTC ${day}) has passed ${warnPct}%. At 100% the assistant stops answering until 00:00 UTC; tickets keep working.`,
      data: { day, percent: Math.floor(share * 100) },
    });
  }
  return null;
}

function budgetExhausted(day, limit = null) {
  return raise(`ai-support:budget-exhausted:${day}`, {
    title: 'AI assistant: today\'s budget is used up',
    body: `The platform-wide daily AI budget (UTC ${day}) is reached. The assistant is not answering until 00:00 UTC; people can still raise tickets. Raise AI_SUPPORT_GLOBAL_DAILY_TOKENS or AI_SUPPORT_GLOBAL_DAILY_COST only with approval.`,
    data: { day, limit }, urgent: true,
  });
}

/** Limits or accounting could not be enforced or recorded: redis, settle, usage_record, limiter. */
function accountingFailure(what, reason = null) {
  return raise(`ai-support:accounting:${what}`, {
    title: `AI assistant: ${{ redis: 'budget unavailable (Redis)', settle: 'budget could not be settled', usage_record: 'usage could not be recorded', limiter: 'per-account limits unavailable (Redis)' }[what] || what}`,
    body: what === 'settle' || what === 'usage_record'
      ? 'Answers continue. An unsettled hold is charged at its full estimate when it expires, so the budget is over-counted, never under-counted.'
      : 'The assistant is not answering (it fails closed). People can still raise tickets.',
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

module.exports = { raise, breakerOpen, turnFailed, budgetShare, budgetExhausted, accountingFailure, budgetMisconfigured, startupCheck, reset, THROTTLE_MS };
