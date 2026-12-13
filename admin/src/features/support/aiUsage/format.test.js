// node --test src/features/support/aiUsage/format.test.js  (from admin/; no dependencies)
import test from 'node:test';
import assert from 'node:assert/strict';
import { UNAVAILABLE, num, pct, money, providerMoney, limitText, usedText, budgetState, shareText, notices } from './format.js';

const today = (extra = {}) => ({
  day: '2026-12-12', usedTokens: 1200, heldTokens: 3000, limits: { tokens: 200000, cost: null, currency: 'INR', warnPct: 80 },
  share: 0.021, settledShare: 0.006, state: 'open', ...extra,
});

test('numbers, shares and money; missing values are a dash, never 0', () => {
  assert.equal(num(null), '—');
  assert.equal(num(1234567), '12,34,567');
  assert.equal(pct(undefined), '—');
  assert.equal(pct(0.456), '46%');
  assert.equal(money(0.00019, 'INR'), 'INR 0.0002');
  assert.equal(money(12.5, 'INR'), 'INR 12.50');
  assert.equal(money(null, 'INR'), '—');
});

test('the provider-reported cost is labelled USD even when estimates are in another currency', () => {
  const data = { currency: 'INR', providerCostCurrency: 'USD' };
  assert.equal(providerMoney(0.0004, data), 'USD 0.0004');
  assert.equal(providerMoney(0.0004, { currency: 'INR' }), 'USD 0.0004'); // an older server without the field
  assert.equal(providerMoney(0, data), '—');
  assert.doesNotMatch(providerMoney(1.5, data), /INR/);
});

test('no budget data is "unavailable", never "no token limit"', () => {
  assert.equal(limitText(null, 'USD'), UNAVAILABLE);
  assert.equal(usedText(null), UNAVAILABLE);
  assert.equal(shareText(null), UNAVAILABLE);
  assert.equal(budgetState(null).key, 'unknown');
  assert.equal(limitText(today(), 'USD'), '2,00,000 tokens');
  assert.equal(limitText(today({ limits: { tokens: null, cost: 5 } }), 'USD'), 'USD 5.00');
  assert.equal(limitText(today({ limits: { tokens: null, cost: null } }), 'USD'), 'No daily limit set');
});

test('settled spend and in-flight holds are told apart; busy is not "used up"', () => {
  assert.equal(usedText(today()), '1,200 tokens spent · 3,000 held by requests in flight');
  assert.equal(shareText(today()), '1% spent · 2% held');
  assert.equal(budgetState(today({ state: 'busy' })).key, 'busy');
  assert.doesNotMatch(budgetState(today({ state: 'busy' })).label, /used up/i);
  assert.equal(budgetState(today({ state: 'spent' })).key, 'spent');
  assert.equal(budgetState(today({ settledShare: 0.85 })).key, 'warn');
  assert.equal(budgetState(today({ settledShare: 0.1, share: 0.95 })).key, 'ok'); // held, not spent: no warning
  assert.equal(shareText(today({ share: null })), 'No limit');
});

test('notices explain why the assistant is not answering', () => {
  assert.deepEqual(notices({}), []);
  const n = notices({ budget: { error: 'AI_BUDGET_UNAVAILABLE', configured: { ok: false, reason: 'no_limit_in_production' } }, pricing: { error: 'bad JSON' } });
  assert.equal(n.length, 3);
  assert.match(n[0], /cannot be read/);
});
