/**
 * ZappyOne Assistant conversations: create, list, read, send, hand over.
 *
 * Every function takes `ctx` = { role, sub } from the verified token and
 * filters by it; a conversation id that is not yours is simply not found.
 */
const mongoose = require('mongoose');
const logger = require('../../core/logger');
const Conversation = require('./conversation.model');
const Message = require('./message.model');
const { redact } = require('./redact');
const { answerTurn, enabled } = require('./orchestrator');
const { triage } = require('./triage');
const config = require('../../config');
const { reserveTurn, releaseTurn: limiterRelease, ready: limiterReady } = require('./limiter');
const escalation = require('./escalation');
const budget = require('./budget');
const usage = require('./usage');
const alerts = require('./alerts');
const teamReplies = require('./team-replies');
const turns = require('./turns');

const { TEAM_STATES } = Conversation;

const AUDIENCE = { user: 'customer', worker: 'servicepro', shop: 'servicepro', event_partner: 'servicepro' };
const LOCK_MS = 30_000;
const HISTORY_KINDS = ['text', 'answer', 'clarify', 'escalation_offer'];
const HISTORY_LIMIT = 10;

const DISCLOSURE = 'I\'m the ZappyOne Assistant, an AI. I can explain how ZappyOne works, check your own bookings and tickets, and raise a ticket with the human team. I can\'t issue refunds, change payouts or make account decisions. Please don\'t share Aadhaar, card, bank details or OTPs here.';
// Per role, so a suggestion only offers what that role's tools can look up (payouts are a pro's alone; tools.js).
const SUGGESTIONS = {
  user: ['Where is my booking?', 'How do refunds work?', 'How do I cancel a booking?', 'Is my repair covered by warranty?', 'Talk to the support team'],
  worker: ['What is my verification status?', 'Where is my payout?', 'Show my recent jobs', 'How do payouts work?', 'Talk to the support team'],
  shop: ['What is my verification status?', 'Show my recent jobs', 'Show my support tickets', 'Talk to the support team'],
  event_partner: ['What is my verification status?', 'Show my recent bookings', 'Show my support tickets', 'Talk to the support team'],
};

const notFound = () => Object.assign(new Error('Conversation not found'), { status: 404 });
const ownerOf = (ctx) => ({ 'owner.kind': ctx.role, 'owner.id': ctx.sub });

function messageView(m) {
  return {
    _id: m._id, role: m.role, kind: m.kind, text: m.text, redacted: Boolean(m.redacted),
    sources: (m.sources || []).map((s) => ({ id: s.id, title: s.title })),
    ticket: m.ticket?.id ? { id: m.ticket.id, reference: m.ticket.reference, reused: Boolean(m.ticket.reused) } : null,
    retryable: Boolean(m.retryable), clientMessageId: m.clientMessageId || null, createdAt: m.createdAt,
    action: m.action || null,
    // The person's message: whether its answer is still coming ('processing'), could not be produced ('failed'),
    // or is in ('completed'). The app shows a waiting line until it is one of the last two.
    ...(m.role === 'user' ? { turn: turnStateOf(m) } : {}),
  };
}

/** The turn state of a person's message; one saved before turns were recorded counts as completed (its reply is looked up). */
function turnStateOf(m) {
  const st = m.turn?.state;
  if (st === 'answer_ready') return 'processing';
  return st || 'completed';
}

async function conversationView(c) {
  let ticket = null;
  if (c.ticketId) {
    const t = await require('../engagement/support-ticket.model').findById(c.ticketId).select('status').lean();
    ticket = { id: c.ticketId, reference: escalation.ticketRef(c.ticketId), status: t?.status || null };
  }
  return {
    _id: c._id, title: c.title, status: c.status, audience: c.audience,
    handoff: { state: c.handoff?.state || 'none', category: c.handoff?.category || null, team: TEAM_STATES.includes(c.handoff?.state) },
    ticket, messageCount: c.messageCount || 0, lastMessageAt: c.lastMessageAt, createdAt: c.createdAt,
  };
}

function status(ctx) {
  // Off when switched off, without a model key, or when the AI limits cannot be enforced
  // (per account: limiter.js; platform-wide: budget.js).
  return { enabled: enabled() && limiterReady() && budget.configured().ok, name: 'ZappyOne Assistant', isAI: true, disclosure: DISCLOSURE, suggestions: SUGGESTIONS[ctx.role] || [] };
}

async function list(ctx) {
  const rows = await Conversation.find(ownerOf(ctx)).sort({ lastMessageAt: -1 }).limit(30).lean();
  return Promise.all(rows.map(conversationView));
}

async function create(ctx) {
  const audience = AUDIENCE[ctx.role];
  if (!audience) throw Object.assign(new Error('Forbidden'), { status: 403 });
  const c = await Conversation.create({ owner: { kind: ctx.role, id: ctx.sub }, audience });
  return conversationView(c.toObject());
}

async function load(ctx, id) {
  if (!mongoose.isValidObjectId(id)) throw notFound();
  const c = await Conversation.findOne({ _id: id, ...ownerOf(ctx) }).lean();
  if (!c) throw notFound();
  return c;
}

// A page of messages: the LATEST page by default, in display order (oldest first), and a cursor for the page before it.
const PAGE = { size: 100, max: 200 };
const badCursor = () => Object.assign(new Error('That page link is not valid. Reload the conversation.'), { status: 400, code: 'BAD_CURSOR' });

/** Opaque cursor for "messages before this one": its time and id, so equal times still have one order. */
const cursorOf = (m) => Buffer.from(`${new Date(m.createdAt).getTime()}.${m._id}`).toString('base64url');
function decodeCursor(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const [ms, id] = Buffer.from(String(raw), 'base64url').toString('utf8').split('.');
  if (!/^\d{1,15}$/.test(ms || '') || !mongoose.isValidObjectId(id) || String(id).length !== 24) throw badCursor();
  return { at: new Date(Number(ms)), id: new mongoose.Types.ObjectId(id) };
}

/**
 * Up to `limit` messages before the cursor (or the latest), ordered by (createdAt, _id): the id breaks ties
 * between messages saved in the same millisecond, so no message is skipped or shown twice across pages.
 */
async function messagePage(conversationId, { before = null, limit = PAGE.size } = {}) {
  const size = Math.min(Math.max(Number.parseInt(limit, 10) || PAGE.size, 1), PAGE.max);
  const filter = { conversationId };
  if (before) filter.$or = [{ createdAt: { $lt: before.at } }, { createdAt: before.at, _id: { $lt: before.id } }];
  const rows = await Message.find(filter).sort({ createdAt: -1, _id: -1 }).limit(size + 1).lean();
  const hasMore = rows.length > size;
  const page = rows.slice(0, size).reverse();
  return { messages: page, hasMore, before: hasMore && page.length ? cursorOf(page[0]) : null };
}

/**
 * Opening the chat finishes what an earlier request left unfinished: team replies of an open takeover
 * window are copied in (team-replies.js), a hand-back in progress is completed, and a send whose server
 * stopped is recovered (its stored reply saved, or the turn marked failed so the app offers a retry).
 * Returns the conversation as it is now.
 */
async function bringUpToDate(ctx, c) {
  await teamReplies.syncConversation(c);
  let now = c;
  if (c.handoff?.state === 'handing_back') {
    const r = await teamReplies.finishHandBack(c._id);
    if (r.conversation) now = r.conversation;
  }
  await recoverStale(ctx, now);
  return now;
}

/**
 * A conversation and one page of its messages. Without `before`: the latest page (what the app shows and
 * polls); with it: the page just before that cursor, for "earlier messages".
 */
async function get(ctx, id, { before = null, limit = PAGE.size } = {}) {
  const cursor = decodeCursor(before);
  let c = await load(ctx, id);
  if (!cursor) c = await bringUpToDate(ctx, c);
  const page = await messagePage(c._id, { before: cursor, limit });
  return {
    conversation: await conversationView(c),
    messages: page.messages.map(messageView),
    page: { hasMore: page.hasMore, before: page.before, limit: Math.min(Math.max(Number.parseInt(limit, 10) || PAGE.size, 1), PAGE.max) },
  };
}

/** A send already answered (or being answered): what it produced so far. Costs no model turn. */
async function replayView(conv, userMsg, answer) {
  return { userMessage: messageView(userMsg), assistantMessage: answer ? messageView(answer) : null, pending: !answer, replayed: true, conversation: await conversationView(conv) };
}
const pendingView = (conv, userMsg) => replayView(conv, userMsg, null);

const BUSY = () => Object.assign(new Error('Still answering your last message. One moment.'), { status: 409, code: 'ASSISTANT_BUSY' });
const CLOSED_CONVERSATION = () => Object.assign(new Error('This conversation is closed. Start a new one.'), { status: 409, code: 'CONVERSATION_CLOSED' });
const TURN_FAILED = () => Object.assign(new Error('This message could not be answered. Send it again as a new message.'), { status: 409, code: 'TURN_FAILED' });

/** One answer at a time per conversation: take the lock, or 409. Returns the locked conversation. */
async function acquireLock(ctx, conv) {
  const now = new Date();
  const locked = await Conversation.findOneAndUpdate(
    { _id: conv._id, ...ownerOf(ctx), $or: [{ busyUntil: null }, { busyUntil: { $lt: now } }] },
    { $set: { busyUntil: new Date(now.getTime() + LOCK_MS) } },
    { new: true },
  ).lean();
  if (!locked) throw BUSY();
  return locked;
}
const unlock = (conv, locked) => Conversation.updateOne({ _id: conv._id, busyUntil: locked.busyUntil }, { $set: { busyUntil: null } }).catch(() => {});

/**
 * Where the person's message goes, decided on the server from the stored state (never the app's):
 *   'team'    the team has the chat (human_active, or a hand-back still copying their replies) and it goes
 *             to the ticket; the model is never called and no AI budget is held
 *   'closed'  the team had it but the ticket was resolved or closed: the chat was handed back (every team
 *             reply copied in first, team-replies.handBack); the assistant answers if it is on, otherwise
 *             the person is told the ticket is closed and offered it and a new one
 *   'model'   the assistant answers (if it is on)
 * Updates locked.handoff when a hand-back finished here.
 */
async function routeOf(ctx, locked) {
  const st = locked.handoff?.state;
  if (st === 'handing_back') {
    const r = await teamReplies.finishHandBack(locked._id);
    if (!r.complete) return 'team';
    if (r.conversation) locked.handoff = r.conversation.handoff;
    return 'model';
  }
  if (st !== 'human_active') return 'model';
  if (await escalation.openTicketOf(ctx, locked)) return 'team';
  const back = await teamReplies.handBack(locked, { state: 'none', by: null, notice: null });
  if (!back.complete) return 'team';
  if (back.conversation) locked.handoff = back.conversation.handoff;
  return 'closed';
}

/**
 * Before a model turn, in this order: the account's turn (limiter.js), then the platform budget's check that
 * a request can fit at all (budget.js reserve). Each provider request then holds its own computed maximum
 * through turn.gate. A refusal here throws; send's finally gives the account's turn back (nothing was sent).
 * The hold id is unique per run, so a run that stopped is charged in full when its hold expires.
 */
async function reserveModelTurn(ctx, conv, clientMessageId, turn) {
  turn.reservation = await reserveTurn(ctx, { conversationId: conv._id, clientMessageId });
  turn.hold = await budget.reserve({ conversationId: conv._id, clientMessageId: `${clientMessageId || 'once'}:${turn.owner}` });
  turn.gate = budget.attemptGate(turn.hold, { maxAttempts: config.aiSupport?.maxAttemptsPerTurn || 0 });
  alerts.budgetShare(turn.hold.day, turn.hold.totals, budget.limits().warnPct);
}

/** Save the person's (redacted) message with its turn leased to this run. A duplicate id that landed meanwhile is answered as a replay. */
async function saveUserMessage(conv, clean, clientMessageId, turn) {
  try {
    return {
      message: (await Message.create({
        conversationId: conv._id, owner: conv.owner, role: 'user', kind: 'text',
        text: clean.text, redacted: clean.redacted, clientMessageId, turn: turns.fresh(turn.owner, turn.route),
      })).toObject(),
    };
  } catch (e) {
    if (e?.code === 11000 && clientMessageId) {
      const prior = await turns.findSent(conv._id, clientMessageId);
      if (prior) return { replay: await replayView(conv, prior, await turns.replyOf(prior)) };
    }
    throw e;
  }
}

/** The person's message could not reach the team (ticket resolved/closed, or gone). Never says it was delivered. */
function closedNotice(ticket) {
  if (!ticket) {
    return { kind: 'notice', action: 'ticket_closed', text: 'Your message is saved here, but it did not reach the ZappyOne team because this chat has no open ticket. Raise a ticket and the team will help.', sources: [], toolsUsed: [] };
  }
  const ref = escalation.ticketRef(ticket._id);
  return {
    kind: 'notice', action: 'ticket_closed', sources: [], toolsUsed: [],
    text: `Ticket ${ref} is ${ticket.status === 'resolved' ? 'resolved' : 'closed'}, so your message did not reach the ZappyOne team. It is saved here. Open the ticket to see what the team said, or raise a new ticket.`,
    ticket: { id: ticket._id, reference: ref, reused: false },
  };
}

/** Taken over: the message goes to the open ticket in one conditional, idempotent write (key: the message id); never the model. */
async function teamTurn(ctx, locked, text, userMsgId) {
  const r = await escalation.forwardToTicket(ctx, locked, text, { key: `aimsg:${userMsgId}` });
  if (!r.ok) return closedNotice(r.ticket);
  const ref = escalation.ticketRef(r.ticket._id);
  return { kind: 'notice', text: `A ZappyOne team member is handling this. Your message was added to ticket ${ref}.`, sources: [], toolsUsed: [], ticket: { id: r.ticket._id, reference: ref, reused: true } };
}

/** The assistant answers, with the last HISTORY_LIMIT exchanges as context; every provider request goes through turn.gate. */
async function modelTurn(ctx, locked, text, userMsg, turn) {
  const history = (await Message.find({ conversationId: locked._id, _id: { $ne: userMsg._id }, kind: { $in: HISTORY_KINDS } })
    .sort({ createdAt: -1, _id: -1 }).limit(HISTORY_LIMIT).select('role text').lean()).reverse();
  const ticketRef = locked.handoff?.state === 'ticket_open' && locked.ticketId ? escalation.ticketRef(locked.ticketId) : null;
  const result = await answerTurn({ ctx, text, history, ticketRef, audience: locked.audience, meter: turn.meter, gate: turn.gate });
  if (result.refusal) reportFailure(result.refusal); // refused mid-turn (budget or attempt cap): alert as the up-front refusal would
  const stored = { ...result }; // the reply only: it is stored on the message until it is saved
  delete stored.refusal;
  return stored;
}

/** The reply a run produces for its route (turn.route). */
function produce(ctx, locked, clean, userMsg, turn) {
  const { route } = turn;
  if (route === 'team') return teamTurn(ctx, locked, clean.text, userMsg._id);
  if (route === 'closed' && !enabled() && !triage(clean.text, ctx)) return escalation.lastTicketOf(locked).then(closedNotice);
  return modelTurn(ctx, locked, clean.text, userMsg, turn);
}

/**
 * Save the reply ONCE (unique per message: replyTo) and update the conversation. A reply another run saved
 * first is returned as it is, and counted once. Returns { answer, updated }.
 */
async function recordTurn(conv, userMsg, result) {
  let answer;
  try {
    answer = await Message.create({
      conversationId: conv._id, owner: conv.owner, role: 'assistant', kind: result.kind, text: result.text,
      sources: result.sources || [], toolsUsed: result.toolsUsed || [], retryable: Boolean(result.retryable),
      model: result.model || null, latencyMs: result.latencyMs ?? null, replyTo: userMsg._id, action: result.action || null,
      ...(result.ticket ? { ticket: result.ticket } : {}),
    });
  } catch (e) {
    if (e?.code !== 11000) throw e;
    return { answer: await turns.replyOf(userMsg), updated: await Conversation.findById(conv._id).lean() };
  }
  const set = { lastMessageAt: new Date() };
  if (!conv.messageCount) set.title = userMsg.text.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New conversation';
  let updated = await Conversation.findOneAndUpdate({ _id: conv._id }, { $set: set, $inc: { messageCount: 2 } }, { new: true }).lean();
  // Remember the suggested handover so "Raise a ticket" files it under the right topic (only from none/offered).
  if (result.kind === 'escalation_offer' && result.handoff) {
    updated = await Conversation.findOneAndUpdate({ _id: conv._id, 'handoff.state': { $in: ['none', 'offered'] } }, {
      $set: {
        'handoff.state': 'offered', 'handoff.category': result.handoff.category || 'other',
        'handoff.summary': result.handoff.summary ? String(result.handoff.summary).slice(0, 200) : null,
        'handoff.priority': result.handoff.priority || 'normal', 'handoff.at': new Date(),
      },
    }, { new: true }).lean() || updated;
  }
  return { answer, updated };
}

/** Save a decided reply and mark the turn completed; the response the person gets. */
async function saveReply(conv, userMsg, result) {
  const { answer, updated } = await recordTurn(conv, userMsg, result);
  await turns.complete(userMsg._id);
  return {
    userMessage: messageView({ ...userMsg, turn: { state: 'completed' } }), assistantMessage: answer ? messageView(answer) : null,
    conversation: await conversationView({ ...(updated || conv), busyUntil: null }), pending: !answer,
  };
}

/** Store the decided reply under this run's lease, then save it. A run that lost its lease stops: the newer run finishes. */
async function deliver(conv, userMsg, turn, result) {
  if (!(await turns.ready(userMsg._id, turn.owner, result, turn.route))) return pendingView(conv, userMsg);
  return saveReply(conv, userMsg, result);
}

/** Alerts and logs for a failed or refused turn; the error itself is the response. */
function reportFailure(e) {
  const failClosed = ['AI_LIMITER_UNAVAILABLE', 'AI_BUDGET_UNAVAILABLE'].includes(e?.code);
  if (!(e?.status >= 400 && e.status < 500) && !failClosed && e?.code !== 'AI_ATTEMPT_LIMIT') logger.warn({ err: e.name, code: e.code }, '[ai-support] send failed');
  if (e?.code === 'AI_LIMITER_UNAVAILABLE') alerts.accountingFailure('limiter');
  if (e?.code === 'AI_BUDGET_UNAVAILABLE') {
    if (['redis', 'timeout', 'script', 'reply'].includes(e.reason)) alerts.accountingFailure('redis', e.reason);
    else alerts.budgetMisconfigured(e.reason);
  }
  if (e?.code === 'AI_BUDGET_EXHAUSTED') alerts.budgetExhausted(e.day, e.limit, e.totals);
  if (e?.code === 'AI_BUDGET_BUSY') alerts.budgetBusy(e.day, e.totals);
}

/** Whether any request of this turn was really sent to the provider (a resting breaker sends nothing). */
const reachedProvider = (turn) => turn.meter.some((a) => a.sent !== false) || (turn.gate?.sent || 0) > turn.meter.length;

/**
 * After every run, on every path: settle this run's budget hold with what was really used (nothing, if the
 * model was never called); give the account's turn back if THIS run reserved it and no request reached the
 * provider (refused by the budget, Redis failing, the save failing, the breaker resting); free the
 * conversation's lock (only this run's).
 */
async function finishTurn(conv, locked, turn) {
  if (turn.hold) await usage.settleTurn(turn.hold, turn.meter, { conversationId: conv._id, messageId: turn.userMsgId, owner: conv.owner });
  const giveBack = turn.reservation && turn.reservation.outcome !== 'reused' && !reachedProvider(turn);
  if (giveBack && (await limiterRelease(turn.reservation)) === 'failed') alerts.accountingFailure('limiter_release');
  await unlock(conv, locked);
}

/**
 * One run of a turn, under the conversation lock, in this order, so that only a real provider request is
 * ever counted and the person's message is never lost:
 *   1. decide the route on the server (routeOf): the team, a closed ticket, or the model
 *   2. only for the model: reserve the account's turn and check the budget (fails closed, before anything
 *      is saved); every provider request then reserves its own maximum
 *   3. save the person's message with its turn leased to this run (or reuse it, when recovering)
 *   4. produce the reply, store it on the message (answer_ready), save it once (completed)
 * On an error after the save, the turn is marked failed (or its stored answer kept) for a retry.
 */
async function runTurn(ctx, conv, locked, { clean, clientMessageId, prior = null, owner = null }) {
  const turn = { reservation: null, hold: null, gate: null, meter: [], userMsgId: prior?._id || null, owner: owner || turns.newOwner(), route: null };
  try {
    turn.route = await routeOf(ctx, locked);
    if (turn.route !== 'team' && enabled() && !triage(clean.text, ctx)) await reserveModelTurn(ctx, conv, clientMessageId, turn);
    let userMsg = prior;
    if (!userMsg) {
      const saved = await saveUserMessage(conv, clean, clientMessageId, turn);
      if (saved.replay) return saved.replay;
      userMsg = saved.message;
      turn.userMsgId = userMsg._id;
    }
    const result = await produce(ctx, locked, clean, userMsg, turn);
    return await deliver(locked, userMsg, turn, result);
  } catch (e) {
    reportFailure(e);
    if (turn.userMsgId) await turns.fail(turn.userMsgId, turn.owner, e);
    throw e;
  } finally {
    await finishTurn(conv, locked, turn);
  }
}

/**
 * A message sent before (same clientMessageId): answered from the database when it is done or being done,
 * finished when it was interrupted:
 *   completed                 its reply
 *   being answered (live lease) pending: the app keeps waiting; no second run
 *   answer_ready, lease gone  the stored reply is saved, without asking the model again (unless the team
 *                             took the chat over meanwhile: then the message goes to the team instead)
 *   processing, lease gone / failed   run again (at most turns.MAX_TRIES runs), under the conversation lock
 */
async function resume(ctx, conv, prior) {
  const st = prior.turn?.state;
  if (!st || st === 'completed') {
    const answer = await turns.replyOf(prior);
    if (answer || st === 'completed') return replayView(conv, prior, answer);
  }
  if (turns.leaseLive(prior)) return pendingView(conv, prior);
  if (st === 'failed' && (prior.turn.tries || 0) >= turns.MAX_TRIES) throw TURN_FAILED();
  const owner = turns.newOwner();
  const claimed = await turns.claim(prior, owner);
  if (!claimed) return pendingView(conv, (await Message.findById(prior._id).lean()) || prior);
  if (claimed.turn.state === 'answer_ready') {
    const current = await load(ctx, conv._id);
    const teamNow = TEAM_STATES.includes(current.handoff?.state) && claimed.turn.route !== 'team';
    if (!teamNow) return saveReply(current, claimed, claimed.turn.result);
    await Message.updateOne({ _id: claimed._id, 'turn.owner': owner }, { $set: { 'turn.state': 'processing' }, $unset: { 'turn.result': 1 } });
  }
  let locked;
  try {
    locked = await acquireLock(ctx, conv);
  } catch (e) {
    await turns.release(claimed._id, owner);
    if (e?.code === 'ASSISTANT_BUSY') return pendingView(conv, claimed);
    throw e;
  }
  return runTurn(ctx, conv, locked, { clean: { text: claimed.text, redacted: claimed.redacted }, clientMessageId: claimed.clientMessageId, prior: claimed, owner });
}

/** Turns of this conversation whose instance stopped: save a stored reply, or mark the rest failed (retryable). Never throws. */
async function recoverStale(ctx, conv) {
  try {
    for (const m of await turns.stale(conv._id)) {
      const teamNow = TEAM_STATES.includes(conv.handoff?.state) && m.turn.route !== 'team';
      const claimed = m.turn.state === 'answer_ready' && m.turn.result && !teamNow ? await turns.claim(m, turns.newOwner()) : null;
      if (claimed?.turn?.state === 'answer_ready') await saveReply(conv, claimed, claimed.turn.result);
      else await turns.expire(m);
    }
  } catch (e) {
    logger.warn({ err: e.name }, '[ai-support] interrupted turn not recovered; the next open or retry tries again');
  }
}

/**
 * One message. A retry (same clientMessageId) is answered or finished from the database (resume); a new one
 * takes the conversation lock (a second message while one is answered is 409, costing nothing) and runs.
 */
async function send(ctx, id, { text, clientMessageId = null }) {
  const conv = await load(ctx, id);
  const prior = await turns.findSent(conv._id, clientMessageId);
  if (prior) return resume(ctx, conv, prior);
  if (conv.status === 'closed') throw CLOSED_CONVERSATION();
  let locked;
  try {
    locked = await acquireLock(ctx, conv);
  } catch (e) {
    const landed = await turns.findSent(conv._id, clientMessageId); // a double tap: the first copy is being answered
    if (landed) return resume(ctx, conv, landed);
    throw e;
  }
  const landed = await turns.findSent(conv._id, clientMessageId); // it landed while we waited for the lock
  if (landed) { await unlock(conv, locked); return resume(ctx, conv, landed); }
  return runTurn(ctx, conv, locked, { clean: redact(text), clientMessageId });
}

async function escalate(ctx, id, body) {
  if (!mongoose.isValidObjectId(id)) throw notFound();
  const { ticket, reused, message } = await escalation.escalate(ctx, id, body);
  const conv = await load(ctx, id);
  return {
    ticket: { id: ticket._id, reference: escalation.ticketRef(ticket._id), status: ticket.status, reused },
    message: messageView(message),
    conversation: await conversationView(conv),
  };
}

/**
 * Admin (support area): the assistant conversations behind ONE support ticket.
 * Reached only through a ticket, so a conversation never handed to the team
 * cannot be read by anyone, and an agent cannot browse conversations by id.
 * Returns the conversation that opened the ticket and any later ones whose
 * handover was added to it. Names and phones stay on the ticket, not here.
 */
/**
 * A ticket and the filter for the assistant conversations behind it: those linked to the ticket
 * AND owned by the person who raised it, even if a link were ever wrong. 404 for a bad or unknown id.
 */
async function ticketScope(ticketId) {
  if (!mongoose.isValidObjectId(ticketId)) throw notFound();
  const SupportTicket = require('../engagement/support-ticket.model');
  const ticket = await SupportTicket.findById(ticketId).select('aiConversationId raisedBy status').lean();
  if (!ticket) throw Object.assign(new Error('Ticket not found'), { status: 404 });
  const or = [{ ticketId: ticket._id }];
  if (ticket.aiConversationId) or.push({ _id: ticket.aiConversationId });
  return { ticket, filter: { $or: or, 'owner.kind': ticket.raisedBy.kind, 'owner.id': ticket.raisedBy.id } };
}

async function adminForTicket(ticketId) {
  const { ticket, filter } = await ticketScope(ticketId);
  const convs = await Conversation.find(filter).sort({ createdAt: 1 }).limit(10).lean();
  return {
    ticketId: ticket._id,
    conversations: await Promise.all(convs.map(async (c) => {
      const messages = await Message.find({ conversationId: c._id }).sort({ createdAt: 1 }).limit(500).lean();
      return {
        conversation: { ...(await conversationView(c)), owner: { kind: c.owner.kind } },
        messages: messages.map((m) => ({ ...messageView(m), toolsUsed: m.toolsUsed || [], model: m.model || null, latencyMs: m.latencyMs ?? null, authorId: m.author?.id || null })),
      };
    })),
  };
}

/**
 * Admin (support area, write): a team member takes over the conversations behind a ticket, or hands
 * them back to the assistant. Same scope as adminForTicket. While taken over, the person's messages go
 * to the ticket and the model is never called (send). Each changed conversation gets a notice, so the
 * person knows who is answering. Returns the conversations and their new state.
 */
async function adminSetHandover(ticketId, adminId, takeOver) {
  const { ticket, filter } = await ticketScope(ticketId);
  const closed = escalation.CLOSED.includes(ticket.status);
  if (takeOver && closed) throw Object.assign(new Error('This ticket is closed. Reopen it before taking over the chat.'), { status: 409, code: 'TICKET_CLOSED' });
  const convs = await Conversation.find(filter).sort({ createdAt: 1 }).limit(10).lean();
  if (!convs.length) throw Object.assign(new Error('No assistant conversation is linked to this ticket.'), { status: 409, code: 'NO_CONVERSATION' });

  const ref = escalation.ticketRef(ticket._id);
  const text = takeOver
    ? `A ZappyOne team member has joined. Your messages now go to them in ticket ${ref}; the assistant will not reply until they hand back.`
    : `The ZappyOne Assistant is answering again.${closed ? '' : ` Ticket ${ref} stays open with the team.`}`;

  const out = [];
  for (const c of convs) {
    out.push(takeOver
      ? await takeOverOne(c, ticket, adminId, text)
      : await handBackOne(c, { state: closed ? 'none' : 'ticket_open', by: null, notice: text }));
  }
  if (out.some((x) => x.busy)) {
    throw Object.assign(new Error('This chat is being handed back right now. Check again in a moment.'), {
      status: 409, code: 'HANDBACK_IN_PROGRESS', conversations: out, retryable: true,
    });
  }
  if (out.some((x) => x.incomplete)) {
    // Some team replies could not be copied into the chat: those chats stay with the team ('handing_back',
    // which behaves as taken over) and nothing is lost. Retrying is safe: progress is saved, copies are
    // idempotent, and opening the chat or the next team reply also finishes it.
    throw Object.assign(new Error('Some of the team\'s replies could not be copied into the chat yet, so it is still with the team. Try handing back again in a moment.'), {
      status: 503, code: 'HANDBACK_INCOMPLETE', conversations: out, retryable: true,
    });
  }
  return { ticketId: ticket._id, conversations: out, changed: out.filter((x) => x.changed).length };
}

/** Take one chat over ('creating' is left alone: a ticket is being raised for it right now), opening a new takeover window. */
async function takeOverOne(c, ticket, adminId, text) {
  const at = new Date();
  const window = await teamReplies.openWindow(c, c.ticketId || ticket._id, at);
  const done = await Conversation.findOneAndUpdate(
    { _id: c._id, 'handoff.state': { $in: ['none', 'offered', 'ticket_open'] } },
    {
      $set: { 'handoff.state': 'human_active', 'handoff.by': adminId, 'handoff.at': at, ...window, ...(!c.ticketId ? { ticketId: ticket._id } : {}), lastMessageAt: at },
      $inc: { messageCount: 1 },
    },
    { new: true },
  ).lean();
  if (done) await Message.create({ conversationId: c._id, owner: c.owner, role: 'assistant', kind: 'notice', text });
  return { id: c._id, state: (done || c).handoff?.state || 'none', changed: Boolean(done) };
}

/** Hand back one chat, only once every team reply is in it (team-replies.handBack, which also posts the notice once). */
async function handBackOne(c, backTo) {
  if (!TEAM_STATES.includes(c.handoff?.state)) return { id: c._id, state: c.handoff?.state || 'none', changed: false };
  const back = await teamReplies.handBack(c, backTo);
  if (back.busy) return { id: c._id, state: 'handing_back', changed: false, busy: true };
  if (!back.complete) return { id: c._id, state: 'handing_back', changed: false, incomplete: true };
  return { id: c._id, state: back.state, changed: back.changed };
}

module.exports = {
  status, list, create, get, send, escalate, adminForTicket, adminSetHandover, messagePage, decodeCursor, cursorOf,
  AUDIENCE, DISCLOSURE, SUGGESTIONS, PAGE, HISTORY_LIMIT,
};
