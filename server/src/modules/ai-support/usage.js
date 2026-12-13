/**
 * Usage accounting for the assistant: what each model request used and cost,
 * what the daily budget is charged, and the daily / monthly totals for admin.
 *
 * Every request went out with its maximum held (budget.js attemptGate), kept on the
 * attempt as `reserved` { tokens, nano, input, output }. What a request is charged
 * (chargeOf), NEVER more than it held:
 *   ok, EMPTY  the tokens the provider reported (tokensOf below):
 *                both counts reported          their sum, exact
 *                the provider's total reported the total, exact; a missing side is the
 *                                              total minus the side that is known
 *                only one side reported        the missing side at its MAXIMUM, never 0: a
 *                                              missing completion at the max_tokens the request
 *                                              was sent with, a missing prompt at its input bound
 *              if it reported none, the whole hold (its maximum), marked estimated
 *   TIMEOUT    the whole hold: the provider may have generated, and billed, an answer
 *              that arrived too late
 *   anything else (RESTING, RATE_LIMITED, UNAVAILABLE, REJECTED, UPSTREAM)
 *              nothing: refused or failed before an answer was generated. This is
 *              an assumption about the provider's billing (docs/ai-support-assistant.md).
 * Reported usage beyond the hold is an OVERRUN (the bound or max_tokens was not
 * honoured): the charge stops at the hold, the excess is recorded on the row
 * (overrunTokens), counted against the daily limit separately (budget.js settle)
 * and alerted. A request without a hold (a caller with no gate) falls back to
 * AI_SUPPORT_BUDGET_CALL_TOKENS / AI_SUPPORT_MAX_TOKENS where a count is missing.
 * Cost is the configured price times those tokens (pricing.js); estimated tokens,
 * and a total whose input/output split is unknown, are priced at the model's dearer
 * rate (and marked estimated). No price: no cost (null).
 */
const logger = require('../../core/logger');
const config = require('../../config');
const pricing = require('./pricing');
const budget = require('./budget');
const alerts = require('./alerts');

const BILLED_WITHOUT_USAGE = new Set(['ok', 'EMPTY', 'TIMEOUT']);

const known = (v) => Number.isFinite(v) && v >= 0;

/**
 * The tokens one answered request used, from what the provider reported: { prompt, completion, total, exact }
 * (prompt/completion null when only the total is known), or null when it reported no count at all.
 */
function tokensOf(usage, reserved = null) {
  if (!usage) return null;
  const p = known(usage.promptTokens) ? usage.promptTokens : null;
  const c = known(usage.completionTokens) ? usage.completionTokens : null;
  const t = known(usage.totalTokens) ? usage.totalTokens : null;
  if (p !== null && c !== null) return { prompt: p, completion: c, total: p + c, exact: true };
  if (t !== null) {
    if (p !== null) return { prompt: p, completion: Math.max(0, t - p), total: Math.max(t, p), exact: true };
    if (c !== null) return { prompt: Math.max(0, t - c), completion: c, total: Math.max(t, c), exact: true };
    return { prompt: null, completion: null, total: t, exact: true };
  }
  if (p !== null) {
    const completion = reserved?.output ?? (config.aiSupport?.maxTokens || budget.limits().callTokens);
    return { prompt: p, completion, total: p + completion, exact: false };
  }
  if (c !== null) {
    const prompt = reserved?.input ?? budget.limits().callTokens;
    return { prompt, completion: c, total: prompt + c, exact: false };
  }
  return null;
}

/** Cost at the model's dearer rate, for tokens whose input/output split is not known. */
const dearCost = (model, tokens) => {
  const price = pricing.priceOf(model);
  return price ? Math.ceil(tokens * Math.max(price.input, price.output) * 1000) : null;
};

/** What the request used or may have used, before the cap: { tokens, nano, estimated, usageReported }. */
function usedBy(a) {
  const t = tokensOf(a.usage, a.reserved);
  if (t && (a.outcome === 'ok' || a.outcome === 'EMPTY')) {
    const split = t.prompt !== null && t.completion !== null;
    return { tokens: t.total, nano: split ? pricing.costNano(a.model, t.prompt, t.completion) : dearCost(a.model, t.total), estimated: !t.exact || !split, usageReported: true };
  }
  if (a.sent !== false && BILLED_WITHOUT_USAGE.has(a.outcome)) {
    if (a.reserved) return { tokens: a.reserved.tokens, nano: priced(a) ? a.reserved.nano : null, estimated: true, usageReported: Boolean(t) };
    const callTokens = budget.limits().callTokens;
    return { tokens: callTokens, nano: dearCost(a.model, callTokens), estimated: true, usageReported: Boolean(t) };
  }
  return { tokens: 0, nano: price0(a), estimated: false, usageReported: Boolean(t) };
}
const priced = (a) => Boolean(pricing.priceOf(a.model));
const price0 = (a) => (priced(a) ? 0 : null);

/** One attempt's charge, capped at what it held; the excess is its overrun. */
function chargeOne(a) {
  const u = usedBy(a);
  const r = a.reserved;
  if (!r) return { chargedTokens: u.tokens, costNano: u.nano, estimated: u.estimated, usageReported: u.usageReported, reservedTokens: null, overrunTokens: 0, overrunNano: 0 };
  const capNano = u.nano !== null && r.nano > 0;
  return {
    chargedTokens: Math.min(u.tokens, r.tokens),
    costNano: capNano ? Math.min(u.nano, r.nano) : u.nano,
    estimated: u.estimated, usageReported: u.usageReported, reservedTokens: r.tokens,
    overrunTokens: Math.max(0, u.tokens - r.tokens),
    overrunNano: capNano ? Math.max(0, u.nano - r.nano) : 0,
  };
}

/** Per-attempt charges and their sums: { rows, tokens, nano, overTokens, overNano }. nano counts priced rows only. */
function chargeOf(attempts = []) {
  const rows = attempts.map((a) => ({ attempt: a, ...chargeOne(a) }));
  const sum = (k) => rows.reduce((s, r) => s + (r[k] || 0), 0);
  return { rows, tokens: sum('chargedTokens'), nano: sum('costNano'), overTokens: sum('overrunTokens'), overNano: sum('overrunNano') };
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
      const s = await budget.settle(hold, { tokens: charge.tokens, nano: charge.nano, overTokens: charge.overTokens, overNano: charge.overNano });
      alerts.budgetShare(s.day, s.totals, budget.limits().warnPct);
    } catch (e) {
      logger.warn({ code: e.code, reason: e.reason }, '[ai-support] budget settle failed; the hold will be charged at its estimate');
      alerts.accountingFailure('settle', e.reason || e.code);
    }
  }
  if (charge.overTokens) {
    // A provider billed more than the request's held maximum: the bound or max_tokens was not honoured.
    logger.warn({ overrunTokens: charge.overTokens }, '[ai-support] a request used more than it held; the overrun is counted against the limit');
    alerts.accountingFailure('reservation_overrun', String(charge.overTokens));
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
      totalTokens: r.attempt.usage?.totalTokens ?? null,
      usageReported: r.usageReported, chargedTokens: r.chargedTokens, costNano: r.costNano, estimated: r.estimated,
      reservedTokens: r.reservedTokens, overrunTokens: r.overrunTokens || 0,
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
  try { today = await budget.status(budget.utcDay(now), now); } catch (e) { todayError = e.code || 'unavailable'; }
  if (today) {
    const { usedNano, heldNano, remainingNano, overrunNano, ...rest } = today;
    today = {
      ...rest, usedCost: pricing.toMoney(usedNano), heldCost: pricing.toMoney(heldNano), overrunCost: pricing.toMoney(overrunNano),
      remainingCost: remainingNano === null ? null : pricing.toMoney(remainingNano),
    };
  }
  const priced = pricing.load();
  return {
    // Estimates (cost) are in the configured currency; the provider's own figure (providerCost) is in USD, unconverted.
    currency: pricing.currency(),
    providerCostCurrency: 'USD',
    pricing: { models: config.aiSupport.models || [], priced: (config.aiSupport.models || []).filter((m) => pricing.priceOf(m)), error: priced.error },
    budget: { configured: budget.configured(), today, error: todayError },
    days: daily.map((d) => money({ day: d._id, ...d, _id: undefined })),
    months: [...months.values()].map(money),
  };
}

module.exports = { chargeOf, tokensOf, settleTurn, summary, PROVIDER_COST_CURRENCY: 'USD' };
