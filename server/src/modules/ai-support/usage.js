/**
 * Usage accounting for the assistant: what each model request used and cost,
 * what the daily budget is charged, and the daily / monthly totals for admin.
 *
 * What a request is charged (chargeOf):
 *   ok, EMPTY  the tokens the provider reported; if it reported none, the per-call
 *              estimate (AI_SUPPORT_BUDGET_CALL_TOKENS), marked estimated
 *   TIMEOUT    the per-call estimate: the provider may have generated, and billed,
 *              an answer that arrived too late
 *   anything else (RESTING, RATE_LIMITED, UNAVAILABLE, REJECTED, UPSTREAM)
 *              nothing: refused or failed before an answer was generated. This is
 *              an assumption about the provider's billing (docs/ai-support-assistant.md).
 * Cost is the configured price times those tokens (pricing.js); estimated tokens
 * are priced at the model's dearer rate. No price: no cost (null).
 */
const logger = require('../../core/logger');
const config = require('../../config');
const pricing = require('./pricing');
const budget = require('./budget');
const alerts = require('./alerts');

const BILLED_WITHOUT_USAGE = new Set(['ok', 'EMPTY', 'TIMEOUT']);

function chargeOne(a) {
  const callTokens = budget.limits().callTokens;
  const reported = a.usage && (a.usage.promptTokens !== null || a.usage.completionTokens !== null);
  if (reported && (a.outcome === 'ok' || a.outcome === 'EMPTY')) {
    const p = a.usage.promptTokens || 0; const c = a.usage.completionTokens || 0;
    return { chargedTokens: p + c, costNano: pricing.costNano(a.model, p, c), estimated: false, usageReported: true };
  }
  if (a.sent !== false && BILLED_WITHOUT_USAGE.has(a.outcome)) {
    const price = pricing.priceOf(a.model);
    return {
      chargedTokens: callTokens,
      costNano: price ? Math.ceil(callTokens * Math.max(price.input, price.output) * 1000) : null,
      estimated: true, usageReported: Boolean(reported),
    };
  }
  return { chargedTokens: 0, costNano: price0(a), estimated: false, usageReported: Boolean(reported) };
}
const price0 = (a) => (pricing.priceOf(a.model) ? 0 : null);

/** Per-attempt charges and their sum: { rows, tokens, nano }. nano counts priced rows only. */
function chargeOf(attempts = []) {
  const rows = attempts.map((a) => ({ attempt: a, ...chargeOne(a) }));
  return {
    rows,
    tokens: rows.reduce((s, r) => s + r.chargedTokens, 0),
    nano: rows.reduce((s, r) => s + (r.costNano || 0), 0),
  };
}

/**
 * After a turn: settle the budget hold with what the attempts used, store one row per attempt,
 * and raise the alerts that apply. Never throws: a failure is logged and alerted, and the hold,
 * if it could not be settled, expires and is charged at its estimate.
 */
async function settleTurn(hold, attempts, { conversationId = null, messageId = null, owner = null } = {}) {
  const charge = chargeOf(attempts);
  if (hold) {
    try {
      const s = await budget.settle(hold, { tokens: charge.tokens, nano: charge.nano });
      alerts.budgetShare(s.day, s.share, budget.limits().warnPct);
    } catch (e) {
      logger.warn({ code: e.code, reason: e.reason }, '[ai-support] budget settle failed; the hold will be charged at its estimate');
      alerts.accountingFailure('settle', e.reason || e.code);
    }
  }
  if (!charge.rows.length) return charge;
  const day = hold?.day || budget.utcDay(Date.now());
  try {
    await require('./usage.model').insertMany(charge.rows.map((r) => ({
      day, conversationId, messageId, owner: owner ? { kind: owner.kind, id: owner.id } : undefined,
      provider: r.attempt.provider || null, model: r.attempt.model || null, responseModel: r.attempt.responseModel || null,
      outcome: String(r.attempt.outcome || 'unknown').slice(0, 30), status: Number.isFinite(r.attempt.status) ? r.attempt.status : null,
      sent: r.attempt.sent !== false,
      promptTokens: r.attempt.usage?.promptTokens ?? null, completionTokens: r.attempt.usage?.completionTokens ?? null,
      usageReported: r.usageReported, chargedTokens: r.chargedTokens, costNano: r.costNano, estimated: r.estimated,
      currency: r.costNano === null ? null : pricing.currency(),
      providerCost: Number.isFinite(r.attempt.usage?.providerCost) ? r.attempt.usage.providerCost : null,
      latencyMs: Number.isFinite(r.attempt.latencyMs) ? r.attempt.latencyMs : null,
    })), { ordered: false });
  } catch (e) {
    logger.warn({ err: e.name }, '[ai-support] usage rows not saved');
    alerts.accountingFailure('usage_record', e.name);
  }
  return charge;
}

const pad = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/**
 * Daily rows for the last `days` UTC days (newest first), totals per calendar month over that range,
 * and today's live budget from Redis (null with a reason when it cannot be read).
 */
async function summary({ days = 31, now = Date.now() } = {}) {
  const span = Math.min(Math.max(Number(days) || 31, 1), 400);
  const from = dayOf(new Date(now - (span - 1) * 86400000));
  const Usage = require('./usage.model');
  const daily = await Usage.aggregate([
    { $match: { day: { $gte: from } } },
    {
      $group: {
        _id: '$day',
        requests: { $sum: 1 },
        answered: { $sum: { $cond: [{ $eq: ['$outcome', 'ok'] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$outcome', 'ok'] }, 0, 1] } },
        promptTokens: { $sum: { $ifNull: ['$promptTokens', 0] } },
        completionTokens: { $sum: { $ifNull: ['$completionTokens', 0] } },
        chargedTokens: { $sum: '$chargedTokens' },
        costNano: { $sum: { $ifNull: ['$costNano', 0] } },
        unpriced: { $sum: { $cond: [{ $eq: ['$costNano', null] }, 1, 0] } },
        estimated: { $sum: { $cond: ['$estimated', 1, 0] } },
        providerCost: { $sum: { $ifNull: ['$providerCost', 0] } },
      },
    },
    { $sort: { _id: -1 } },
  ]);
  const months = new Map();
  for (const d of daily) {
    const m = d._id.slice(0, 7);
    const t = months.get(m) || { month: m, requests: 0, answered: 0, failed: 0, promptTokens: 0, completionTokens: 0, chargedTokens: 0, costNano: 0, unpriced: 0, estimated: 0, providerCost: 0 };
    for (const k of Object.keys(t)) if (k !== 'month') t[k] += d[k] || 0;
    months.set(m, t);
  }
  const money = (row) => {
    const { costNano, ...rest } = row;
    return { ...rest, cost: pricing.toMoney(costNano) };
  };
  let today = null; let todayError = null;
  try { today = await budget.status(budget.utcDay(now)); } catch (e) { todayError = e.code || 'unavailable'; }
  if (today) {
    const { usedNano, heldNano, ...rest } = today;
    today = { ...rest, usedCost: pricing.toMoney(usedNano), heldCost: pricing.toMoney(heldNano) };
  }
  const priced = pricing.load();
  return {
    currency: pricing.currency(),
    pricing: { models: config.aiSupport.models || [], priced: (config.aiSupport.models || []).filter((m) => pricing.priceOf(m)), error: priced.error },
    budget: { configured: budget.configured(), today, error: todayError },
    days: daily.map((d) => money({ day: d._id, ...d, _id: undefined })),
    months: [...months.values()].map(money),
  };
}

module.exports = { chargeOf, settleTurn, summary };
