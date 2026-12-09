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
const { reserveTurn, ready: limiterReady } = require('./limiter');
const escalation = require('./escalation');
const budget = require('./budget');
const usage = require('./usage');
const alerts = require('./alerts');
const teamReplies = require('./team-replies');

const AUDIENCE = { user: 'customer', worker: 'servicepro', shop: 'servicepro', event_partner: 'servicepro' };
const LOCK_MS = 30_000;
const HISTORY_KINDS = ['text', 'answer', 'clarify', 'escalation_offer'];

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

async function get(ctx, id) {
  const c = await load(ctx, id);
  // Taken over: bring in any team reply not copied yet (team-replies.js), so the person sees it here.
  if (c.handoff?.state === 'human_active') await teamReplies.syncConversation(c);
  const messages = await Message.find({ conversationId: c._id }).sort({ createdAt: 1 }).limit(200).lean();
  return { conversation: await conversationView(c), messages: messages.map(messageView) };
}

/** A retried send (same clientMessageId) returns what the first one produced, and costs no model turn. */
async function replay(conv, userMsg) {
  const answer = await Message.findOne({ conversationId: conv._id, replyTo: userMsg._id }).lean();
  return { userMessage: messageView(userMsg), assistantMessage: answer ? messageView(answer) : null, pending: !answer, replayed: true };
}

const BUSY = () => Object.assign(new Error('Still answering your last message. One moment.'), { status: 409, code: 'ASSISTANT_BUSY' });

/**
 * One message, in this order, so that only a real model call is ever counted:
 *   1. a retry of a message already received is answered from the database
 *   2. the conversation lock (a refused, busy request costs nothing)
 *   3. decide whether the model will be called (not for a handed-over
 *      conversation, a safety/"talk to a person" triage, or a switched-off assistant)
 *   4. only then reserve a turn: fails closed (limiter.js) before anything is saved
 *   5. save, answer, save; the lock is released on every path
 */
async function send(ctx, id, { text, clientMessageId = null }) {
  const conv = await load(ctx, id);
  if (clientMessageId) {
    const prior = await Message.findOne({ conversationId: conv._id, clientMessageId }).lean();
    if (prior) return { ...(await replay(conv, prior)), conversation: await conversationView(conv) };
  }
  if (conv.status === 'closed') throw Object.assign(new Error('This conversation is closed. Start a new one.'), { status: 409, code: 'CONVERSATION_CLOSED' });

  const now = new Date();
  const locked = await Conversation.findOneAndUpdate(
    { _id: conv._id, ...ownerOf(ctx), $or: [{ busyUntil: null }, { busyUntil: { $lt: now } }] },
    { $set: { busyUntil: new Date(now.getTime() + LOCK_MS) } },
    { new: true },
  ).lean();
  if (!locked) throw BUSY();

  let hold = null; // platform budget hold (budget.js), settled in finally
  const meter = []; // every model request this turn makes (usage.js)
  let userMsgId = null;
  try {
    // The same message may have landed while we waited for the lock (two taps, one id).
    if (clientMessageId) {
      const prior = await Message.findOne({ conversationId: conv._id, clientMessageId }).lean();
      if (prior) return { ...(await replay(conv, prior)), conversation: await conversationView(locked) };
    }

    const clean = redact(text);
    let handedOver = locked.handoff?.state === 'human_active';
    if (handedOver && !(await escalation.openTicketOf(ctx, locked))) {
      // The team resolved or closed the ticket: the assistant answers again, and nothing goes into a closed ticket.
      // Their last replies are copied in first, so nothing they wrote is missed.
      await teamReplies.syncConversation(locked);
      await Conversation.updateOne({ _id: conv._id, 'handoff.state': 'human_active' }, { $set: { 'handoff.state': 'none', 'handoff.by': null, 'handoff.at': new Date() } });
      handedOver = false;
    }
    const callsModel = !handedOver && enabled() && !triage(clean.text, ctx);
    // No model call without a reservation; a retry of the same message reuses its reservation.
    // Then the platform-wide daily budget (budget.js): it holds an estimate now and is settled after the turn.
    if (callsModel) {
      await reserveTurn(ctx, { conversationId: conv._id, clientMessageId });
      hold = await budget.reserve({ conversationId: conv._id, clientMessageId });
      alerts.budgetShare(hold.day, hold.share, budget.limits().warnPct);
    }

    let userMsg;
    try {
      userMsg = await Message.create({
        conversationId: conv._id, owner: conv.owner, role: 'user', kind: 'text',
        text: clean.text, redacted: clean.redacted, clientMessageId,
      });
      userMsgId = userMsg._id;
    } catch (e) {
      if (e?.code === 11000 && clientMessageId) {
        const prior = await Message.findOne({ conversationId: conv._id, clientMessageId }).lean();
        return { ...(await replay(conv, prior)), conversation: await conversationView(locked) };
      }
      throw e;
    }

    let result;
    if (handedOver) {
      const ticket = await escalation.forwardToTicket(ctx, locked, clean.text);
      result = ticket
        ? { kind: 'notice', text: `A ZappyOne team member is handling this. Your message was added to ticket ${escalation.ticketRef(ticket._id)}.`, sources: [], toolsUsed: [], ticket: { id: ticket._id, reference: escalation.ticketRef(ticket._id), reused: true } }
        : { kind: 'notice', text: 'A ZappyOne team member is handling this. Please reply in your ticket under Help & Support.', sources: [], toolsUsed: [] };
    } else {
      const history = (await Message.find({ conversationId: conv._id, _id: { $ne: userMsg._id }, kind: { $in: HISTORY_KINDS } })
        .sort({ createdAt: -1 }).limit(10).select('role text').lean()).reverse();
      const ticketRef = locked.handoff?.state === 'ticket_open' && locked.ticketId ? escalation.ticketRef(locked.ticketId) : null;
      result = await answerTurn({ ctx, text: clean.text, history, ticketRef, audience: locked.audience, meter });
    }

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
    return { userMessage: messageView(userMsg), assistantMessage: messageView(answer), conversation: await conversationView({ ...updated, busyUntil: null }), pending: false };
  } catch (e) {
    const failClosed = ['AI_LIMITER_UNAVAILABLE', 'AI_BUDGET_UNAVAILABLE'].includes(e?.code);
    if (!(e?.status >= 400 && e.status < 500) && !failClosed) logger.warn({ err: e.name, code: e.code }, '[ai-support] send failed');
    if (e?.code === 'AI_LIMITER_UNAVAILABLE') alerts.accountingFailure('limiter');
    if (e?.code === 'AI_BUDGET_UNAVAILABLE') {
      if (['redis', 'timeout', 'script', 'reply'].includes(e.reason)) alerts.accountingFailure('redis', e.reason);
      else alerts.budgetMisconfigured(e.reason);
    }
    if (e?.code === 'AI_BUDGET_EXHAUSTED') alerts.budgetExhausted(e.day, e.limit);
    throw e;
  } finally {
    // The budget hold is settled with what was really used (nothing, if the model was never called).
    if (hold) await usage.settleTurn(hold, meter, { conversationId: conv._id, messageId: userMsgId, owner: conv.owner });
    // Every path frees the conversation for the next message, and only this request's own lock.
    await Conversation.updateOne({ _id: conv._id, busyUntil: locked.busyUntil }, { $set: { busyUntil: null } }).catch(() => {});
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
  const from = takeOver ? { $in: ['none', 'offered', 'ticket_open'] } : 'human_active';
  const set = takeOver
    ? { 'handoff.state': 'human_active', 'handoff.by': adminId, 'handoff.at': new Date() }
    : { 'handoff.state': closed ? 'none' : 'ticket_open', 'handoff.by': null, 'handoff.at': new Date() };
  const text = takeOver
    ? `A ZappyOne team member has joined. Your messages now go to them in ticket ${ref}; the assistant will not reply until they hand back.`
    : `The ZappyOne Assistant is answering again.${closed ? '' : ` Ticket ${ref} stays open with the team.`}`;

  const out = [];
  for (const c of convs) {
    // Handing back: copy the team's last replies in first, so the person sees everything they wrote.
    if (!takeOver) await teamReplies.syncConversation(c);
    const done = await Conversation.findOneAndUpdate(
      { _id: c._id, 'handoff.state': from },
      { $set: { ...set, ...(takeOver && !c.ticketId ? { ticketId: ticket._id } : {}), lastMessageAt: new Date() }, $inc: { messageCount: 1 } },
      { new: true },
    ).lean();
    if (done) await Message.create({ conversationId: c._id, owner: c.owner, role: 'assistant', kind: 'notice', text });
    out.push({ id: c._id, state: (done || c).handoff?.state || 'none', changed: Boolean(done) });
  }
  return { ticketId: ticket._id, conversations: out, changed: out.filter((x) => x.changed).length };
}

module.exports = { status, list, create, get, send, escalate, adminForTicket, adminSetHandover, AUDIENCE, DISCLOSURE, SUGGESTIONS };
