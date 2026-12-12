/**
 * Handing an assistant conversation to the ZappyOne team, through the
 * existing support tickets (engagement/), never a parallel system.
 *
 * - The person asks for it (the app's "Raise a ticket"); the model can only
 *   suggest it. The ticket is raised by the signed-in account.
 * - One ticket per conversation: asking again while it is open adds to it.
 * - An open assistant ticket on the same topic from the last 24 hours is
 *   reused too, so a person who starts a new chat about the same problem does
 *   not open a second ticket. The team sees which conversation each note came from.
 * - The ticket carries a short, redacted transcript and links the
 *   conversation (aiConversationId), which the team can read in admin.
 * - A double tap cannot open two: the conversation is claimed first.
 */
const SupportTicket = require('../engagement/support-ticket.model');
const { openTicket, SLA_HOURS } = require('../engagement/support-ticket.service');
const Conversation = require('./conversation.model');

const { TEAM_STATES } = Conversation;
const Message = require('./message.model');
const { redact } = require('./redact');
const { CATEGORIES } = require('./prompt');

const CLOSED = ['resolved', 'closed'];
// What escalation reads of a ticket: never its message list, which grows without bound.
const TICKET_FIELDS = '_id raisedBy subject category priority status';
const REUSE_WINDOW_MS = 24 * 3600 * 1000;
const WHO = { user: 'Customer', worker: 'Pro', shop: 'Partner', event_partner: 'Event partner' };
const ticketRef = (id) => `#${String(id).slice(-8)}`;

/** A transcript the team can read at a glance: the summary, the note, the latest messages. Max 2000 characters. */
async function transcript(conv, { note, summary }) {
  const recent = await Message.find({ conversationId: conv._id, kind: { $in: ['text', 'answer', 'clarify', 'escalation_offer'] } })
    .sort({ createdAt: -1 }).limit(8).select('role text').lean();
  const lines = recent.reverse().map((m) => `${m.role === 'user' ? WHO[conv.owner.kind] || 'Person' : 'Assistant (AI)'}: ${m.text.replace(/\s+/g, ' ').slice(0, 240)}`);
  const head = [
    `Raised from a ZappyOne Assistant (AI) conversation (${String(conv._id)}).`,
    `Summary: ${summary || conv.title || 'not given'}`,
    note ? `Their note: ${note}` : null,
    'Recent messages (sensitive numbers removed):',
  ].filter(Boolean).join('\n');
  let body = `${head}\n${lines.join('\n')}`;
  if (body.length > 2000) body = `${body.slice(0, 1990)}…`;
  return body;
}

/**
 * Append the person's words to THEIR ticket, only while it is still open, in ONE conditional write: the
 * filter carries the ticket id, the raiser (kind and id) and the open status, so an admin closing the
 * ticket between any earlier read and this write leaves the ticket untouched (no read-then-$push race).
 * `key` (optional) makes the append idempotent: a ticket that already has a message with that key is not
 * appended to again, and the result says it was already delivered.
 * Returns { ok: true, ticket, duplicate } or { ok: false, reason: 'closed' | 'not_found', ticket }.
 * Never reports ok unless the words are in the ticket.
 */
async function appendToTicket(ticketId, ctx, text, { key = null } = {}) {
  const scope = { _id: ticketId, 'raisedBy.kind': ctx.role, 'raisedBy.id': ctx.sub };
  const entry = { from: ctx.role, fromId: ctx.sub, text: String(text).slice(0, 2000), at: new Date(), ...(key ? { key } : {}) };
  const ticket = await SupportTicket.findOneAndUpdate(
    { ...scope, status: { $nin: CLOSED }, ...(key ? { 'messages.key': { $ne: key } } : {}) },
    { $push: { messages: entry } },
    { new: true, projection: TICKET_FIELDS },
  ).lean();
  if (ticket) {
    const moved = await SupportTicket.updateOne({ _id: ticket._id, status: 'waiting_user' }, { $set: { status: 'in_progress' } });
    if (moved.modifiedCount) ticket.status = 'in_progress';
    require('../engagement/support-notify').toAdmin(ticket, entry.text);
    return { ok: true, ticket, duplicate: false };
  }
  // Nothing matched: already delivered under this key, closed, or not this person's ticket.
  const current = await SupportTicket.findOne(scope).select(TICKET_FIELDS).lean();
  if (!current) return { ok: false, reason: 'not_found', ticket: null };
  if (key && await SupportTicket.exists({ ...scope, 'messages.key': key })) return { ok: true, ticket: current, duplicate: true };
  return { ok: false, reason: 'closed', ticket: current };
}

async function saveTicketMessage(conv, ctx, ticket, reused) {
  const hours = SLA_HOURS[ticket.priority] || SLA_HOURS.normal;
  const text = reused
    ? `Added to your open ticket ${ticketRef(ticket._id)}. The ZappyOne team will reply there and send you a notification.`
    : `Ticket ${ticketRef(ticket._id)} is open with the ZappyOne team. They aim to reply within ${hours} hour${hours === 1 ? '' : 's'}, in the ticket and as a notification.`;
  return Message.create({
    conversationId: conv._id, owner: conv.owner, role: 'assistant', kind: 'ticket', text,
    ticket: { id: ticket._id, reference: ticketRef(ticket._id), reused },
  });
}

/**
 * The conversation's ticket, if it is still open: the note goes in only if the ticket is STILL open at the
 * write (appendToTicket). Returns { ticket, reused, message }, or null when there is no open ticket (closed
 * meanwhile included): a new one is then raised.
 */
async function addToOpenTicket(conv, ctx, cleanNote) {
  if (!conv.ticketId) return null;
  const open = await SupportTicket.findOne({ _id: conv.ticketId, 'raisedBy.kind': ctx.role, 'raisedBy.id': ctx.sub, status: { $nin: CLOSED } })
    .select(TICKET_FIELDS).lean();
  if (!open) return null;
  const added = cleanNote ? await appendToTicket(open._id, ctx, cleanNote) : { ok: true, ticket: open };
  if (!added.ok) return null;
  return { ticket: added.ticket, reused: true, message: await saveTicketMessage(conv, ctx, added.ticket, true) };
}

/**
 * The team had this chat and its ticket is closed: hand it back first (every team reply copied in), so
 * raising a new ticket never abandons a hand-back half way (team-replies.js). 503 while it cannot finish.
 */
async function handBackFirst(conv) {
  if (!TEAM_STATES.includes(conv.handoff?.state)) return;
  const back = await require('./team-replies').handBack(conv.toObject(), { state: 'none', by: null, notice: null });
  if (!back.complete) throw Object.assign(new Error('Your last ticket is still being wrapped up. Try again in a moment.'), { status: 503, code: 'HANDBACK_INCOMPLETE', retryable: true });
  if (back.conversation) conv.handoff = back.conversation.handoff;
}

/**
 * Returns { ticket, reused, message }. `category`/`note` come from the person;
 * the rest from the conversation. Throws 404 for a conversation that is not theirs.
 */
async function escalate(ctx, conversationId, { category, note } = {}) {
  const owner = { 'owner.kind': ctx.role, 'owner.id': ctx.sub };
  const conv = await Conversation.findOne({ _id: conversationId, ...owner });
  if (!conv) throw Object.assign(new Error('Conversation not found'), { status: 404 });
  const cleanNote = note ? redact(note).text.trim() : '';

  // Already handed over and still open: add to it.
  const existing = await addToOpenTicket(conv, ctx, cleanNote);
  if (existing) return existing;
  await handBackFirst(conv);

  // Claim the conversation so a second tap waits instead of opening another ticket.
  const previous = conv.handoff?.state || 'none';
  const claimed = await Conversation.findOneAndUpdate(
    { _id: conv._id, ...owner, 'handoff.state': { $nin: ['creating', ...TEAM_STATES] } },
    { $set: { 'handoff.state': 'creating', 'handoff.at': new Date() } },
  );
  if (!claimed) throw Object.assign(new Error('Your ticket is being raised. One moment.'), { status: 409, code: 'ALREADY_ESCALATING' });

  try {
    const cat = CATEGORIES.includes(category) ? category : (CATEGORIES.includes(conv.handoff?.category) ? conv.handoff.category : 'other');
    const priority = conv.handoff?.priority || 'normal';
    const summary = conv.handoff?.summary || null;
    const description = await transcript(conv, { note: cleanNote, summary });

    // $eq: each value is matched as a plain value, never read as a query operator.
    const recent = await SupportTicket.findOne({
      'raisedBy.kind': { $eq: ctx.role }, 'raisedBy.id': { $eq: ctx.sub }, source: 'ai_assistant', category: { $eq: cat },
      status: { $nin: CLOSED }, createdAt: { $gte: new Date(Date.now() - REUSE_WINDOW_MS) },
    }).sort({ createdAt: -1 }).select(TICKET_FIELDS).lean();
    // Reused only if it is still open when the transcript is written into it; closed meanwhile: a new one.
    const added = recent ? await appendToTicket(recent._id, ctx, description) : null;
    let ticket = added?.ok ? added.ticket : null;
    const reused = Boolean(ticket);
    if (!ticket) {
      const subject = `Assistant: ${summary || conv.title || 'Help needed'}`.slice(0, 200);
      ticket = await openTicket({
        raisedBy: { kind: ctx.role, id: ctx.sub },
        category: cat, subject, description, priority, source: 'ai_assistant', aiConversationId: conv._id,
      });
    }
    await Conversation.updateOne({ _id: conv._id }, {
      $set: { ticketId: ticket._id, 'handoff.state': 'ticket_open', 'handoff.category': cat, 'handoff.at': new Date() },
    });
    const message = await saveTicketMessage(conv, ctx, ticket, reused);
    await Conversation.updateOne({ _id: conv._id }, { $inc: { messageCount: 1 }, $set: { lastMessageAt: new Date() } });
    return { ticket, reused, message };
  } catch (e) {
    await Conversation.updateOne({ _id: conv._id, 'handoff.state': 'creating' }, { $set: { 'handoff.state': previous } });
    throw e;
  }
}

/**
 * A team member has taken over (handoff.state 'human_active'): the person's message goes into the ticket
 * instead of to the model, in one conditional write (appendToTicket). `key` is the chat message's id, so a
 * retried or recovered send adds it once. Returns appendToTicket's result; { ok: false, reason: 'no_ticket' }
 * when the conversation has no ticket.
 */
async function forwardToTicket(ctx, conv, text, { key = null } = {}) {
  if (!conv.ticketId) return { ok: false, reason: 'no_ticket', ticket: null };
  return appendToTicket(conv.ticketId, ctx, text, { key });
}

/** The conversation's ticket, if it is still open and raised by this person; otherwise null. Never a closed one. */
function openTicketOf(ctx, conv) {
  if (!conv.ticketId) return null;
  return SupportTicket.findOne({ _id: conv.ticketId, 'raisedBy.kind': ctx.role, 'raisedBy.id': ctx.sub, status: { $nin: CLOSED } })
    .select(TICKET_FIELDS).lean();
}

/** The conversation's ticket in any status, raised by the conversation's owner; null when it has none. */
function lastTicketOf(conv) {
  if (!conv.ticketId) return Promise.resolve(null);
  return SupportTicket.findOne({ _id: conv.ticketId, 'raisedBy.kind': conv.owner.kind, 'raisedBy.id': conv.owner.id }).select(TICKET_FIELDS).lean();
}

module.exports = { lastTicketOf, escalate, forwardToTicket, appendToTicket, openTicketOf, ticketRef, transcript, CLOSED, TICKET_FIELDS };
