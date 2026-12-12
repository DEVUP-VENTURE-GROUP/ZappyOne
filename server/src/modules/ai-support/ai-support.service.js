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
  };
}

async function conversationView(c) {
  let ticket = null;
  if (c.ticketId) {
    const t = await require('../engagement/support-ticket.model').findById(c.ticketId).select('status').lean();
    ticket = { id: c.ticketId, reference: escalation.ticketRef(c.ticketId), status: t?.status || null };
  }
  return {
    _id: c._id, title: c.title, status: c.status, audience: c.audience,
    handoff: { state: c.handoff?.state || 'none', category: c.handoff?.category || null },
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
 * A conversation and one page of its messages. Without `before`: the latest page (what the app shows and
 * polls); with it: the page just before that cursor, for "earlier messages".
 */
async function get(ctx, id, { before = null, limit = PAGE.size } = {}) {
  const cursor = decodeCursor(before);
  const c = await load(ctx, id);
  // Taken over: bring in any team reply not copied yet (team-replies.js), so the person sees it here.
  if (!cursor && c.handoff?.state === 'human_active') await teamReplies.syncConversation(c);
  const page = await messagePage(c._id, { before: cursor, limit });
  return {
    conversation: await conversationView(c),
    messages: page.messages.map(messageView),
    page: { hasMore: page.hasMore, before: page.before, limit: Math.min(Math.max(Number.parseInt(limit, 10) || PAGE.size, 1), PAGE.max) },
  };
}

/** A retried send (same clientMessageId) returns what the first one produced, and costs no model turn. */
async function replay(conv, userMsg) {
  const answer = await Message.findOne({ conversationId: conv._id, replyTo: userMsg._id }).lean();
  return { userMessage: messageView(userMsg), assistantMessage: answer ? messageView(answer) : null, pending: !answer, replayed: true };
}

/** The reply to an earlier send of the same message, if there was one. */
async function replayIfSeen(conv, clientMessageId, viewOf) {
  if (!clientMessageId) return null;
  const prior = await Message.findOne({ conversationId: conv._id, clientMessageId }).lean();
  return prior ? { ...(await replay(conv, prior)), conversation: await conversationView(viewOf) } : null;
}

const BUSY = () => Object.assign(new Error('Still answering your last message. One moment.'), { status: 409, code: 'ASSISTANT_BUSY' });
const CLOSED_CONVERSATION = () => Object.assign(new Error('This conversation is closed. Start a new one.'), { status: 409, code: 'CONVERSATION_CLOSED' });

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

/**
 * Whether the person's message goes to the team. A taken-over chat whose ticket the team resolved or closed
 * is handed back first (team-replies.handBack: every team reply is copied in before it leaves 'human_active');
 * if that catch-up cannot finish, it stays with the team and the next message tries again.
 */
async function goesToTeam(ctx, locked) {
  if (locked.handoff?.state !== 'human_active') return false;
  if (await escalation.openTicketOf(ctx, locked)) return true;
  const back = await teamReplies.handBack(locked, { 'handoff.state': 'none', 'handoff.by': null });
  return !back.complete;
}

/**
 * Before a model turn, in this order: the account's turn (limiter.js), then the platform budget for the turn's
 * FIRST provider request (budget.js). Further requests (tools, fallbacks) each reserve through turn.gate.
 * A refusal here throws; send's finally gives the account's turn back (nothing reached the provider).
 */
async function reserveModelTurn(ctx, conv, clientMessageId, turn) {
  turn.reservation = await reserveTurn(ctx, { conversationId: conv._id, clientMessageId });
  turn.hold = await budget.reserve({ conversationId: conv._id, clientMessageId });
  turn.gate = budget.attemptGate(turn.hold, { maxAttempts: config.aiSupport?.maxAttemptsPerTurn || 0 });
  alerts.budgetShare(turn.hold.day, turn.hold.totals, budget.limits().warnPct);
}

/** Save the person's (redacted) message. A duplicate id that landed meanwhile is answered as a replay. */
async function saveUserMessage(conv, locked, clean, clientMessageId) {
  try {
    return {
      message: await Message.create({
        conversationId: conv._id, owner: conv.owner, role: 'user', kind: 'text',
        text: clean.text, redacted: clean.redacted, clientMessageId,
      }),
    };
  } catch (e) {
    if (e?.code === 11000 && clientMessageId) {
      const prior = await Message.findOne({ conversationId: conv._id, clientMessageId }).lean();
      return { replay: { ...(await replay(conv, prior)), conversation: await conversationView(locked) } };
    }
    throw e;
  }
}

/** Taken over: the message goes to the open ticket; the reply is a notice, never the model. */
async function teamTurn(ctx, locked, text) {
  const ticket = await escalation.forwardToTicket(ctx, locked, text);
  return ticket
    ? { kind: 'notice', text: `A ZappyOne team member is handling this. Your message was added to ticket ${escalation.ticketRef(ticket._id)}.`, sources: [], toolsUsed: [], ticket: { id: ticket._id, reference: escalation.ticketRef(ticket._id), reused: true } }
    : { kind: 'notice', text: 'A ZappyOne team member is handling this. Please reply in your ticket under Help & Support.', sources: [], toolsUsed: [] };
}

/** The assistant answers, with the last HISTORY_LIMIT exchanges as context; every provider request goes through turn.gate. */
async function modelTurn(ctx, locked, text, userMsg, turn) {
  const history = (await Message.find({ conversationId: locked._id, _id: { $ne: userMsg._id }, kind: { $in: HISTORY_KINDS } })
    .sort({ createdAt: -1, _id: -1 }).limit(HISTORY_LIMIT).select('role text').lean()).reverse();
  const ticketRef = locked.handoff?.state === 'ticket_open' && locked.ticketId ? escalation.ticketRef(locked.ticketId) : null;
  const result = await answerTurn({ ctx, text, history, ticketRef, audience: locked.audience, meter: turn.meter, gate: turn.gate });
  if (result.refusal) reportFailure(result.refusal); // refused mid-turn (budget or attempt cap): alert as the up-front refusal would
  return result;
}

/** Save the reply and update the conversation (title, handover offer, counts). Returns the updated conversation. */
async function recordTurn(conv, locked, clean, userMsg, result) {
  const answer = await Message.create({
    conversationId: conv._id, owner: conv.owner, role: 'assistant', kind: result.kind, text: result.text,
    sources: result.sources || [], toolsUsed: result.toolsUsed || [], retryable: Boolean(result.retryable),
    model: result.model || null, latencyMs: result.latencyMs ?? null, replyTo: userMsg._id,
    ...(result.ticket ? { ticket: result.ticket } : {}),
  });
  const set = { lastMessageAt: new Date() };
  if (!locked.messageCount) set.title = clean.text.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New conversation';
  // Remember the suggested handover so "Raise a ticket" files it under the right topic.
  if (result.kind === 'escalation_offer' && result.handoff && ['none', 'offered'].includes(locked.handoff?.state || 'none')) {
    Object.assign(set, {
      'handoff.state': 'offered', 'handoff.category': result.handoff.category || 'other',
      'handoff.summary': result.handoff.summary ? String(result.handoff.summary).slice(0, 200) : null,
      'handoff.priority': result.handoff.priority || 'normal', 'handoff.at': new Date(),
    });
  }
  const updated = await Conversation.findOneAndUpdate({ _id: conv._id }, { $set: set, $inc: { messageCount: 2 } }, { new: true }).lean();
  return { answer, updated };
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
 * After every send, on every path: settle the budget hold with what was really used (nothing, if the model
 * was never called); give the account's turn back if no request reached the provider (refused by the budget,
 * Redis failing, the save failing, the breaker resting); free the conversation's lock (only this request's).
 */
async function finishTurn(conv, locked, turn) {
  const othersHold = turn.replayed && turn.hold?.outcome === 'reused'; // a duplicate that lost the race: the hold is the first request's
  if (turn.hold && !othersHold) await usage.settleTurn(turn.hold, turn.meter, { conversationId: conv._id, messageId: turn.userMsgId, owner: conv.owner });
  const giveBack = turn.reservation && !reachedProvider(turn) && !(turn.replayed && turn.reservation.outcome === 'reused');
  if (giveBack && (await limiterRelease(turn.reservation)) === 'failed') alerts.accountingFailure('limiter_release');
  await Conversation.updateOne({ _id: conv._id, busyUntil: locked.busyUntil }, { $set: { busyUntil: null } }).catch(() => {});
}

/**
 * One message, in this order, so that only a real provider request is ever counted:
 *   1. a retry of a message already received is answered from the database
 *   2. the conversation lock (a refused, busy request costs nothing)
 *   3. decide whether the model will be called (not for a handed-over conversation,
 *      a safety/"talk to a person" triage, or a switched-off assistant)
 *   4. only then reserve: the account's turn, then the budget for the first request
 *      (fails closed, before anything is saved); every further request reserves itself
 *   5. save, answer, save; finishTurn settles, gives back an unused turn and unlocks on every path
 */
async function send(ctx, id, { text, clientMessageId = null }) {
  const conv = await load(ctx, id);
  const seen = await replayIfSeen(conv, clientMessageId, conv);
  if (seen) return seen;
  if (conv.status === 'closed') throw CLOSED_CONVERSATION();
  const locked = await acquireLock(ctx, conv);
  const turn = { reservation: null, hold: null, gate: null, meter: [], userMsgId: null, replayed: false };
  try {
    // The same message may have landed while we waited for the lock (two taps, one id).
    const landed = await replayIfSeen(conv, clientMessageId, locked);
    if (landed) return landed;
    const clean = redact(text);
    const toTeam = await goesToTeam(ctx, locked);
    if (!toTeam && enabled() && !triage(clean.text, ctx)) await reserveModelTurn(ctx, conv, clientMessageId, turn);

    const saved = await saveUserMessage(conv, locked, clean, clientMessageId);
    if (saved.replay) { turn.replayed = true; return saved.replay; }
    turn.userMsgId = saved.message._id;

    const result = toTeam ? await teamTurn(ctx, locked, clean.text) : await modelTurn(ctx, locked, clean.text, saved.message, turn);
    const { answer, updated } = await recordTurn(conv, locked, clean, saved.message, result);
    return { userMessage: messageView(saved.message), assistantMessage: messageView(answer), conversation: await conversationView({ ...updated, busyUntil: null }), pending: false };
  } catch (e) {
    reportFailure(e);
    throw e;
  } finally {
    await finishTurn(conv, locked, turn);
  }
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
  // 'creating' is left alone: a ticket is being raised for it right now.
  const set = takeOver
    ? { 'handoff.state': 'human_active', 'handoff.by': adminId, 'handoff.at': new Date() }
    : { 'handoff.state': closed ? 'none' : 'ticket_open', 'handoff.by': null, 'handoff.at': new Date() };
  const text = takeOver
    ? `A ZappyOne team member has joined. Your messages now go to them in ticket ${ref}; the assistant will not reply until they hand back.`
    : `The ZappyOne Assistant is answering again.${closed ? '' : ` Ticket ${ref} stays open with the team.`}`;

  const out = [];
  for (const c of convs) {
    out.push(takeOver ? await takeOverOne(c, ticket, set, text) : await handBackOne(c, set, text));
  }
  const incomplete = out.filter((x) => x.incomplete).length;
  if (incomplete) {
    // Some team replies could not be copied into the chat: those chats stay with the team (human_active) and
    // nothing is lost. Retrying is safe: copies are idempotent and chats already handed back stay handed back.
    throw Object.assign(new Error('Some of the team\'s replies could not be copied into the chat yet, so it is still with the team. Try handing back again in a moment.'), {
      status: 503, code: 'HANDBACK_INCOMPLETE', conversations: out, retryable: true,
    });
  }
  return { ticketId: ticket._id, conversations: out, changed: out.filter((x) => x.changed).length };
}

async function takeOverOne(c, ticket, set, text) {
  const done = await Conversation.findOneAndUpdate(
    { _id: c._id, 'handoff.state': { $in: ['none', 'offered', 'ticket_open'] } },
    { $set: { ...set, ...(!c.ticketId ? { ticketId: ticket._id } : {}), lastMessageAt: new Date() }, $inc: { messageCount: 1 } },
    { new: true },
  ).lean();
  if (done) await Message.create({ conversationId: c._id, owner: c.owner, role: 'assistant', kind: 'notice', text });
  return { id: c._id, state: (done || c).handoff?.state || 'none', changed: Boolean(done) };
}

/** Hand back one chat, only once every team reply is in it (team-replies.handBack). */
async function handBackOne(c, set, text) {
  if (c.handoff?.state !== 'human_active') return { id: c._id, state: c.handoff?.state || 'none', changed: false };
  const back = await teamReplies.handBack(c, set, { $inc: { messageCount: 1 }, $max: { lastMessageAt: new Date() } });
  if (!back.complete) return { id: c._id, state: 'human_active', changed: false, incomplete: true };
  if (back.changed) await Message.create({ conversationId: c._id, owner: c.owner, role: 'assistant', kind: 'notice', text });
  const now = back.changed ? back.conversation : await Conversation.findById(c._id).select('handoff').lean();
  return { id: c._id, state: now?.handoff?.state || 'none', changed: back.changed };
}

module.exports = {
  status, list, create, get, send, escalate, adminForTicket, adminSetHandover, messagePage, decodeCursor, cursorOf,
  AUDIENCE, DISCLOSURE, SUGGESTIONS, PAGE, HISTORY_LIMIT,
};
