/**
 * One assistant turn: from the person's (already redacted) message to the
 * reply that is saved and shown.
 *
 *   triage            safety and "talk to a person" never wait for the model
 *   knowledge         approved passages for this audience (knowledge.js)
 *   model             through the provider abstraction (ai/provider.js)
 *   tools             at most two restricted, owner-scoped lookups (tools.js)
 *   guard             every reply checked before it is shown (respond.js)
 *
 * Returns a plain reply object; persistence is the caller's (ai-support.service).
 * Logs only ids, counts, codes and timings, never what anyone wrote.
 */
const config = require('../../config');
const logger = require('../../core/logger');
const { completeWithFallback, getProvider } = require('../ai/provider');
const { retrieve } = require('./knowledge');
const { runTool } = require('./tools');
const { systemPrompt, historyMessages, userTurn, toolTurn } = require('./prompt');
const { parseReply, guardMessage } = require('./respond');
const { triage } = require('./triage');
const { redact } = require('./redact');
const breaker = require('../../core/resilience/breaker');
const alerts = require('./alerts');

const MAX_MODEL_CALLS = 3;
// The assistant's own circuit breaker: its model failures never rest ZappyLens or admin AI ('openrouter').
const BREAKER_KEY = 'openrouter:ai-support';
const MAX_TOOL_CALLS = 2;

const UNAVAILABLE_TEXT = 'Sorry, I can\'t answer right now. Please try again in a moment, or raise a ticket and the ZappyOne team will help.';
const DISABLED_TEXT = 'The assistant is not available right now. You can raise a ticket and the ZappyOne team will help.';
const UNSURE_TEXT = 'I\'m not sure I understood that. Could you say it another way? I can also raise a ticket with the ZappyOne team.';

const enabled = () => Boolean(config.aiSupport?.enabled) && getProvider().enabled();

const reply = (kind, text, extra = {}) => ({
  kind, text, sources: [], toolsUsed: [], handoff: null, retryable: false, model: null, guard: null, ...extra,
});

/**
 * @param ctx      { role, sub } from the verified token
 * @param text     the person's message, redacted
 * @param history  earlier messages, oldest first: [{ role, text }]
 * @param ticketRef '#ab12cd34' when a ticket is already open for this conversation
 * @param meter    optional array: every model request this turn makes (or tries) is pushed onto it,
 *                 with its tokens and outcome, for usage accounting and the budget (usage.js)
 * @param gate     optional budget.attemptGate: awaited before EVERY outbound HTTP request (fallbacks
 *                 included); when it refuses, nothing is sent and the turn ends with an 'unavailable'
 *                 reply carrying `refusal` (the budget or attempt-cap error), never a provider failure
 */
async function answerTurn({ ctx, text, history = [], ticketRef = null, audience, meter = null, gate = null }) {
  const started = Date.now();
  const log = { role: ctx.role, calls: 0, tools: [], denied: 0, outcome: null };
  const done = (r) => {
    log.outcome = r.kind;
    logger.info({ ...log, model: r.model, guard: r.guard, latencyMs: Date.now() - started }, '[ai-support] turn');
    return { ...r, latencyMs: Date.now() - started };
  };

  const fixed = triage(text, ctx);
  if (fixed) {
    if (ticketRef) return done(reply('answer', `${fixed.priority === 'urgent' ? 'If you are in danger, call 112 now and use SOS in the app. ' : ''}Your ticket ${ticketRef} is open with the ZappyOne team; they will reply there.`, { guard: 'triage' }));
    return done(reply('escalation_offer', fixed.message, { handoff: { category: fixed.category, summary: fixed.summary, priority: fixed.priority }, guard: 'triage' }));
  }
  if (!enabled()) return done(reply('unavailable', DISABLED_TEXT));

  let passages = [];
  try {
    // The question plus the person's previous line, so "and how long does it take?" still finds its topic.
    const lastUser = [...history].reverse().find((m) => m.role === 'user');
    passages = await retrieve(`${text} ${lastUser?.text || ''}`, { audience });
  } catch (e) {
    logger.warn({ err: e.name }, '[ai-support] knowledge lookup failed; answering without it');
  }

  const past = historyMessages(history.slice(-10));
  const messages = [
    { role: 'system', content: systemPrompt({ role: ctx.role, passages, ticketRef }) },
    ...past,
    userTurn(text),
  ];
  // Earlier exchanges may be dropped to fit the budget or a model's context window (budget.js fit); nothing else is.
  if (gate) gate.trimmable = new Set(past);
  const deadline = started + (config.aiSupport.turnBudgetMs || 18000);
  const toolsUsed = [];
  const seenCalls = new Set();
  let model = null;
  let nudged = false;

  while (log.calls < MAX_MODEL_CALLS) {
    let out;
    const seen = meter ? meter.length : 0;
    try {
      log.calls += 1;
      out = await completeWithFallback({
        models: config.aiSupport.models, messages, json: true, deadline,
        maxTokens: config.aiSupport.maxTokens, temperature: 0.2, title: 'ZappyOne Assistant', breakerKey: BREAKER_KEY,
        onAttempt: meter ? (a) => meter.push(a) : null,
        beforeAttempt: gate ? gate.beforeAttempt : null,
      });
    } catch (e) {
      log.error = e.code || 'UNKNOWN';
      if (gate?.refusal && e === gate.refusal) {
        // Refused before sending (budget or attempt cap): not a provider failure, so no failure alert and no breaker.
        return done(reply('unavailable', e.message, { retryable: e.code === 'AI_BUDGET_BUSY' || e.code === 'AI_BUDGET_UNAVAILABLE', model, refusal: e }));
      }
      alerts.turnFailed(log.error);
      if (breaker.stateOf(BREAKER_KEY).openUntil > Date.now()) alerts.breakerOpen(BREAKER_KEY);
      return done(reply('unavailable', UNAVAILABLE_TEXT, { retryable: true, model }));
    }
    // An answer always counts: if no attempt reported it (a provider without accounting), it is charged at the estimate.
    if (meter && !meter.slice(seen).some((a) => a.outcome === 'ok')) {
      meter.push({ provider: out.provider || null, model: out.model || null, responseModel: out.model || null, outcome: 'ok', status: null, sent: true, usage: out.usage || null, latencyMs: null, reserved: gate?.last || null });
    }
    model = out.model;
    const parsed = parseReply(out.text);

    if (!parsed) {
      // One reminder of the format, then give up gracefully.
      if (nudged) return done(reply('clarify', UNSURE_TEXT, { model, guard: 'invalid_reply' }));
      nudged = true;
      messages.push({ role: 'assistant', content: out.text.slice(0, 2000) }, { role: 'user', content: 'That was not valid. Reply with exactly one JSON object in one of the allowed shapes.' });
      continue;
    }

    if (parsed.type === 'tool') {
      const key = `${parsed.tool}:${JSON.stringify(parsed.args)}`;
      let result;
      if (toolsUsed.length >= MAX_TOOL_CALLS || seenCalls.has(key)) result = { ok: false, error: 'limit_reached' };
      else result = await runTool(ctx, parsed.tool, parsed.args);
      seenCalls.add(key);
      if (result.ok) { toolsUsed.push(parsed.tool); log.tools.push(parsed.tool); } else if (result.error === 'not_available') log.denied += 1;
      messages.push(
        { role: 'assistant', content: JSON.stringify({ type: 'tool', tool: parsed.tool, args: parsed.args }) },
        toolTurn(parsed.tool, result.ok ? result.result : { error: result.error }),
      );
      continue;
    }

    const g = guardMessage(parsed.message, { toolsUsed });
    const guard = g.blocked ? g.reason : g.reason || null;
    const known = new Map(passages.map((p) => [p.id, p.title]));
    const sources = (parsed.sources || []).filter((id) => known.has(id)).map((id) => ({ id, title: known.get(id) }));
    const base = { model, toolsUsed, guard, sources: g.blocked ? [] : sources };

    if (parsed.type === 'escalate' || g.offerHuman || (parsed.type === 'answer' && parsed.offerHuman)) {
      if (ticketRef) {
        // Never a second ticket: point to the open one.
        const lead = parsed.type === 'escalate' && !g.blocked ? 'The ZappyOne team has this.' : g.message;
        return done(reply('answer', `${lead} Your ticket ${ticketRef} is open; the team will reply there.`, base));
      }
      const summary = parsed.type === 'escalate' && parsed.summary ? redact(parsed.summary).text : null;
      return done(reply('escalation_offer', g.message, {
        ...base,
        handoff: { category: parsed.type === 'escalate' ? parsed.category : 'other', summary, priority: 'normal' },
      }));
    }
    return done(reply(parsed.type === 'clarify' ? 'clarify' : 'answer', g.message, base));
  }
  // Out of model calls (it kept asking for tools).
  return done(reply('escalation_offer', 'I couldn\'t find a clear answer to that. I can raise a ticket so the ZappyOne team can help.', {
    model, toolsUsed, guard: 'call_limit', handoff: { category: 'other', summary: null, priority: 'normal' },
  }));
}

module.exports = { answerTurn, enabled, UNAVAILABLE_TEXT, DISABLED_TEXT, BREAKER_KEY };
