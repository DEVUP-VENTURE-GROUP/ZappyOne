/**
 * While a ZappyOne team member has taken over an assistant chat (handoff.state
 * 'human_active'), the person's messages go to the support ticket
 * (ai-support.service send). This brings the team's replies the other way: each
 * admin reply on the ticket is copied into the chat, so the person reads it where
 * they are talking.
 *
 * Who sees what:
 *   - only conversations linked to the ticket AND owned by the account that raised
 *     it (the same scope as the admin takeover), and only while taken over;
 *   - only admin replies written since that takeover (handoff.at); earlier ticket
 *     history stays on the ticket;
 *   - shown as role 'team', kind 'team_reply' ("ZappyOne team" in the app), never as
 *     the AI; the admin's id is kept on the message for the team and the audit;
 *   - redacted like every chat message, and never sent to the model
 *     (HISTORY_KINDS in ai-support.service).
 *
 * Copies are idempotent: each carries the ticket message's id, unique per
 * conversation (message.model), so running a sync twice, or two syncs at once,
 * posts each reply once. A copy keeps the reply's own time, so the chat stays in
 * the order things happened even when a copy lands late.
 *
 * Syncs run right after an admin replies (engagement.controller), whenever the
 * person opens the chat, and before the chat leaves 'human_active' (hand-back, or
 * the ticket being closed), so a reply whose first copy failed still arrives.
 */
const logger = require('../../core/logger');
const Conversation = require('./conversation.model');
const Message = require('./message.model');
const { redact } = require('./redact');

const MAX_COPIES = 50;

/** Copy this ticket's admin replies into these conversations (already scoped to the raiser). Returns copies made. */
async function mirror(ticket, convs) {
  let made = 0;
  for (const c of convs) {
    if (c.handoff?.state !== 'human_active' || !c.handoff?.at) continue;
    const since = new Date(c.handoff.at).getTime();
    const replies = (ticket.messages || [])
      .filter((m) => m.from === 'admin' && m._id && typeof m.text === 'string' && m.text.trim() && new Date(m.at || 0).getTime() >= since)
      .slice(-MAX_COPIES);
    if (!replies.length) continue;
    const have = new Set((await Message.find({ conversationId: c._id, ticketMessageId: { $in: replies.map((m) => m._id) } })
      .select('ticketMessageId').lean()).map((m) => String(m.ticketMessageId)));
    let copied = 0;
    for (const m of replies) {
      if (have.has(String(m._id))) continue;
      const clean = redact(m.text.slice(0, 4000));
      try {
        await Message.create({
          conversationId: c._id, owner: c.owner, role: 'team', kind: 'team_reply',
          text: clean.text, redacted: clean.redacted,
          author: { kind: 'admin', id: m.fromId || undefined }, ticketMessageId: m._id,
          createdAt: m.at, updatedAt: m.at,
        });
        copied += 1;
      } catch (e) {
        if (e?.code !== 11000) throw e; // another sync copied it first
      }
    }
    if (copied) {
      await Conversation.updateOne({ _id: c._id }, { $inc: { messageCount: copied }, $max: { lastMessageAt: new Date() } });
      made += copied;
    }
  }
  return made;
}

/** After an admin reply: the ticket's taken-over conversations, owned by its raiser. Never throws. */
async function syncTicket(ticket) {
  try {
    if (!ticket?._id || !ticket.raisedBy) return 0;
    const or = [{ ticketId: ticket._id }];
    if (ticket.aiConversationId) or.push({ _id: ticket.aiConversationId });
    const convs = await Conversation.find({
      $or: or, 'owner.kind': ticket.raisedBy.kind, 'owner.id': ticket.raisedBy.id, 'handoff.state': 'human_active',
    }).limit(10).lean();
    if (!convs.length) return 0;
    const fresh = ticket.messages ? ticket : await require('../engagement/support-ticket.model').findById(ticket._id).lean();
    return await mirror(fresh, convs);
  } catch (e) {
    logger.warn({ err: e.name, code: e.code }, '[ai-support] team reply copy failed; it is retried when the chat is opened');
    return 0;
  }
}

/** One conversation the account owns (already loaded by owner): catch up before it is shown or leaves 'human_active'. */
async function syncConversation(conv) {
  try {
    if (conv?.handoff?.state !== 'human_active' || !conv.ticketId) return 0;
    const ticket = await require('../engagement/support-ticket.model').findOne({
      _id: conv.ticketId, 'raisedBy.kind': conv.owner.kind, 'raisedBy.id': conv.owner.id,
    }).select('messages raisedBy').lean();
    if (!ticket) return 0;
    return await mirror(ticket, [conv]);
  } catch (e) {
    logger.warn({ err: e.name, code: e.code }, '[ai-support] team reply catch-up failed');
    return 0;
  }
}

module.exports = { syncTicket, syncConversation, mirror };
