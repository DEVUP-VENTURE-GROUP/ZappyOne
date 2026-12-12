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

/** Append the person's words to the ticket in one write (no read of its messages); a ticket waiting on them is back in progress. */
async function addToTicket(ticket, ctx, text) {
  await SupportTicket.updateOne({ _id: ticket._id }, { $push: { messages: { from: ctx.role, fromId: ctx.sub, text: text.slice(0, 2000), at: new Date() } } });
  const moved = await SupportTicket.updateOne({ _id: ticket._id, status: 'waiting_user' }, { $set: { status: 'in_progress' } });
  if (moved.modifiedCount) ticket.status = 'in_progress';
  require('../engagement/support-notify').toAdmin(ticket, text);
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
 * Returns { ticket, reused, message }. `category`/`note` come from the person;
 * the rest from the conversation. Throws 404 for a conversation that is not theirs.
 */
async function escalate(ctx, conversationId, { category, note } = {}) {
  const owner = { 'owner.kind': ctx.role, 'owner.id': ctx.sub };
  const conv = await Conversation.findOne({ _id: conversationId, ...owner });
  if (!conv) throw Object.assign(new Error('Conversation not found'), { status: 404 });
  const cleanNote = note ? redact(note).text.trim() : '';

  // Already handed over and still open: add to it.
  if (conv.ticketId) {
    const open = await SupportTicket.findOne({ _id: conv.ticketId, 'raisedBy.kind': ctx.role, 'raisedBy.id': ctx.sub, status: { $nin: CLOSED } })
      .select(TICKET_FIELDS).lean();
    if (open) {
      if (cleanNote) await addToTicket(open, ctx, cleanNote);
      const message = await saveTicketMessage(conv, ctx, open, true);
      return { ticket: open, reused: true, message };
    }
  }

  // Claim the conversation so a second tap waits instead of opening another ticket.
  const previous = conv.handoff?.state || 'none';
  const claimed = await Conversation.findOneAndUpdate(
    { _id: conv._id, ...owner, 'handoff.state': { $ne: 'creating' } },
    { $set: { 'handoff.state': 'creating', 'handoff.at': new Date() } },
  );
  if (!claimed) throw Object.assign(new Error('Your ticket is being raised. One moment.'), { status: 409, code: 'ALREADY_ESCALATING' });

  try {
    const cat = CATEGORIES.includes(category) ? category : (CATEGORIES.includes(conv.handoff?.category) ? conv.handoff.category : 'other');
    const priority = conv.handoff?.priority || 'normal';
    const summary = conv.handoff?.summary || null;
    const description = await transcript(conv, { note: cleanNote, summary });

    let ticket = await SupportTicket.findOne({
      'raisedBy.kind': ctx.role, 'raisedBy.id': ctx.sub, source: 'ai_assistant', category: cat,
      status: { $nin: CLOSED }, createdAt: { $gte: new Date(Date.now() - REUSE_WINDOW_MS) },
    }).sort({ createdAt: -1 }).select(TICKET_FIELDS).lean();
    const reused = Boolean(ticket);
    if (ticket) {
      await addToTicket(ticket, ctx, description);
    } else {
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
 * A team member has taken over (handoff.state 'human_active'): the person's
 * message goes into the ticket instead of to the model.
 */
async function forwardToTicket(ctx, conv, text) {
  const ticket = await openTicketOf(ctx, conv);
  if (!ticket) return null;
  await addToTicket(ticket, ctx, text);
  return ticket;
}

/** The conversation's ticket, if it is still open and raised by this person; otherwise null. Never a closed one. */
function openTicketOf(ctx, conv) {
  if (!conv.ticketId) return null;
  return SupportTicket.findOne({ _id: conv.ticketId, 'raisedBy.kind': ctx.role, 'raisedBy.id': ctx.sub, status: { $nin: CLOSED } })
    .select(TICKET_FIELDS).lean();
}

module.exports = { escalate, forwardToTicket, openTicketOf, ticketRef, transcript, CLOSED, TICKET_FIELDS };
