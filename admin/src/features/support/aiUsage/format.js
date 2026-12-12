/**
 * Formatting and state rules for the admin "AI assistant usage and budget" panel, kept pure so they can be
 * tested on their own (node --test src/features/support/aiUsage/format.test.js).
 *
 * Currencies: estimated costs are in the configured estimate currency (AI_SUPPORT_PRICING_CURRENCY,
 * `data.currency`); the provider's own reported cost is in USD (`data.providerCostCurrency`, OpenRouter
 * credits) and is never shown in the estimate currency, because nothing converts it.
 */

export const UNAVAILABLE = 'Unavailable';
export const DASH = '—';

const missing = (v) => v === null || v === undefined || Number.isNaN(Number(v));

export const num = (n) => (missing(n) ? DASH : Number(n).toLocaleString('en-IN'));
export const pct = (s) => (missing(s) ? DASH : `${Math.round(Number(s) * 100)}%`);

/** An amount with its currency; small amounts keep four decimals. */
export function money(v, currency) {
  if (missing(v)) return DASH;
  const n = Number(v);
  return `${currency} ${n.toFixed(n < 1 ? 4 : 2)}`;
}

/** The provider-reported cost: always labelled in its own currency (USD), never the estimate currency. */
export const providerMoney = (v, data) => (missing(v) || Number(v) === 0 ? DASH : money(v, data?.providerCostCurrency || 'USD'));

/**
 * The daily limit as text. Without today's budget data (Redis unreadable), the limits are UNKNOWN: never
 * "no token limit", which would read as if the cap were switched off.
 */
export function limitText(today, currency) {
  if (!today) return UNAVAILABLE;
  const tokens = today.limits?.tokens;
  const cost = today.limits?.cost;
  if (!tokens && !cost) return 'No daily limit set';
  return [tokens ? `${num(tokens)} tokens` : null, cost ? money(cost, currency) : null].filter(Boolean).join(' · ');
}

/** Today's spend, keeping settled spend apart from what requests in flight hold. */
export function usedText(today) {
  if (!today) return UNAVAILABLE;
  return `${num(today.usedTokens)} tokens spent · ${num(today.heldTokens)} held by requests in flight`;
}

/**
 * Where today stands, for the badge:
 *   unknown  no budget data could be read
 *   spent    settled spend leaves no room: the assistant is off until 00:00 UTC
 *   busy     the rest is held by requests in flight: it frees up as they finish (not used up)
 *   warn     settled spend passed the warning share
 *   ok
 */
export function budgetState(today) {
  if (!today) return { key: 'unknown', label: 'Budget unavailable', tone: 'red' };
  if (today.state === 'spent') return { key: 'spent', label: 'Used up for today', tone: 'red' };
  if (today.state === 'busy') return { key: 'busy', label: 'Busy: the rest is held by requests in flight', tone: 'amber' };
  const settled = today.settledShare ?? today.share;
  if (!missing(settled) && settled * 100 >= (today.limits?.warnPct || 80)) return { key: 'warn', label: 'Past the warning level', tone: 'amber' };
  return { key: 'ok', label: 'Within budget', tone: 'slate' };
}

export const TONE = { red: 'text-red-700', amber: 'text-amber-700', slate: 'text-slate-800' };

/** The share line: settled, and in flight beside it. */
export function shareText(today) {
  if (!today) return UNAVAILABLE;
  const settled = today.settledShare ?? null;
  const all = today.share ?? null;
  if (missing(all)) return 'No limit';
  if (missing(settled)) return pct(all);
  const held = Math.max(0, all - settled);
  return held > 0.004 ? `${pct(settled)} spent · ${pct(held)} held` : `${pct(settled)} spent`;
}

/** Notices for the panel: why the budget cannot be read or enforced, or prices could not be read. */
export function notices(data) {
  const out = [];
  if (data?.budget?.error) out.push(`Today's budget cannot be read (${data.budget.error}). The assistant is not answering while it cannot.`);
  const cfg = data?.budget?.configured;
  if (cfg && !cfg.ok) out.push(`The budget cannot be enforced as configured (${cfg.reason}). The assistant is not answering.`);
  if (data?.pricing?.error) out.push(`Prices could not be read: ${data.pricing.error}.`);
  return out;
}
