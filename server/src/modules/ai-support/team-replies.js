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
 * Catch-up (catchUp) pages through the ticket's admin replies OLDEST FIRST,
 * PAGE_SIZE at a time, filtered and sliced in MongoDB (the ticket's whole message
 * list is never loaded), and copies every one not copied yet. It reports whether
 * it finished: { copied, complete }. complete is false when a copy failed or the
 * MAX_PAGES bound was reached with replies left, and the caller must then not
 * treat the chat as caught up.
 *
 * Syncs run right after an admin replies (engagement.controller), whenever the
 * person opens the chat, and before the chat leaves 'human_active' (handBack: the
 * admin hand-back, or the ticket being closed). handBack leaves 'human_active'
 * only after a COMPLETE catch-up; otherwise the chat stays taken over and a later
 * retry (idempotent) finishes it.
 */
const logger = require('../../core/logger');
const Conversation = require('./conversation.model');
const Message = require('./message.model');
const { redact } = require('./redact');

const PAGE_SIZE = 50;
const MAX_PAGES = 40; // 2000 replies in one takeover; past that a catch-up reports itself incomplete

const SupportTicket = () => require('../engagement/support-ticket.model');

/**
 * One page of the ticket's admin replies in [since, until], oldest first, only if the ticket was raised
 * by this owner. Filtered and sliced inside MongoDB. Returns null when the ticket is not theirs.
 */
async function replyPage(ticketId, owner, { since, until = null, skip = 0, size = PAGE_SIZE }) {
  const window = [{ $eq: ['$$m.from', 'admin'] }, { $gte: ['$$m.at', since] }];
  if (until) window.push({ $lte: ['$$m.at', until] });
  const [row] = await SupportTicket().aggregate([
    { $match: { _id: ticketId, 'raisedBy.kind': owner.kind, 'raisedBy.id': owner.id } },
    { $project: { page: { $slice: [{ $filter: { input: { $ifNull: ['$messages', []] }, as: 'm', cond: { $and: window } } }, skip, size] } } },
  ]);
  return row ? row.page : null;
}

/** Copy the replies of one page that this conversation does not have yet. Returns { copied, failed }. */
async function copyPage(conv, replies) {
  const usable = replies.filter((m) => m._id && typeof m.text === 'string' && m.text.trim());
  if (!usable.length) return { copied: 0, failed: 0 };
  const have = new Set((await Message.find({ conversationId: conv._id, ticketMessageId: { $in: usable.map((m) => m._id) } })
    .select('ticketMessageId').limit(usable.length).lean()).map((m) => String(m.ticketMessageId)));
  let copied = 0;
  let failed = 0;
  for (const m of usable) {
    if (have.has(String(m._id))) continue;
    const clean = redact(m.text.slice(0, 4000));
    try {
      await Message.create({
        conversationId: conv._id, owner: conv.owner, role: 'team', kind: 'team_reply',
        text: clean.text, redacted: clean.redacted,
        author: { kind: 'admin', id: m.fromId || undefined }, ticketMessageId: m._id,
        createdAt: m.at, updatedAt: m.at,
      });
      copied += 1;
    } catch (e) {
      if (e?.code !== 11000) { failed += 1; logger.warn({ err: e.name, code: e.code }, '[ai-support] team reply copy failed'); }
      // 11000: another sync copied it first, which is success
    }
  }
  if (copied) await Conversation.updateOne({ _id: conv._id }, { $inc: { messageCount: copied }, $max: { lastMessageAt: new Date() } });
  return { copied, failed };
}

/**
 * Copy every admin reply on the conversation's ticket written in the takeover window
 * [conv.handoff.at, until] that the conversation does not have yet, oldest first.
 * The conversation must already be scoped to its owner. Never throws.
 * Returns { copied, complete }: complete is true only when every reply in the window is in the chat.
 */
async function catchUp(conv, { until = null } = {}) {
  if (!conv?.ticketId || !conv.handoff?.at) return { copied: 0, complete: true };
  const since = new Date(conv.handoff.at);
  let copied = 0;
  try {
    for (let p = 0; p < MAX_PAGES; p += 1) {
      const page = await replyPage(conv.ticketId, conv.owner, { since, until, skip: p * PAGE_SIZE });
      if (page === null) return { copied, complete: true }; // not this owner's ticket: nothing of it belongs here
      const r = await copyPage(conv, page);
      copied += r.copied;
      if (r.failed) return { copied, complete: false };
      if (page.length < PAGE_SIZE) return { copied, complete: true };
    }
    logger.warn({ pages: MAX_PAGES }, '[ai-support] team reply catch-up stopped at its page bound; replies are left');
    return { copied, complete: false };
  } catch (e) {
    logger.warn({ err: e.name, code: e.code }, '[ai-support] team reply catch-up failed');
    return { copied, complete: false };
  }
}

/** After an admin reply: the ticket's taken-over conversations, owned by its raiser. Never throws. Returns copies made. */
async function syncTicket(ticket) {
  try {
    if (!ticket?._id || !ticket.raisedBy) return 0;
    const or = [{ ticketId: ticket._id }];
    if (ticket.aiConversationId) or.push({ _id: ticket.aiConversationId });
    const convs = await Conversation.find({
      $or: or, 'owner.kind': ticket.raisedBy.kind, 'owner.id': ticket.raisedBy.id, 'handoff.state': 'human_active',
    }).limit(10).lean();
    let made = 0;
    for (const c of convs) made += (await catchUp(c.ticketId ? c : { ...c, ticketId: ticket._id })).copied;
    return made;
  } catch (e) {
    logger.warn({ err: e.name, code: e.code }, '[ai-support] team reply copy failed; it is retried when the chat is opened');
    return 0;
  }
}

/** One conversation the account owns (already loaded by owner), while taken over: catch up before it is shown. Returns copies made. */
async function syncConversation(conv) {
  if (conv?.handoff?.state !== 'human_active') return 0;
  return (await catchUp(conv)).copied;
}

/**
 * Leave 'human_active' for `set` (the hand-back, or the ticket being closed), never losing a team reply:
 *   1. catch up; if it is not complete, stop: the chat stays taken over (and its messages keep going to
 *      the ticket), and a later retry finishes the hand-back
 *   2. switch the state, only if it is still the same takeover (handoff.at unchanged)
 *   3. copy any reply written between step 1 and the switch (the window ends at the switch, so a
 *      reply written after the hand-back stays on the ticket only)
 * Returns { changed, complete, conversation } (conversation: the updated one when changed).
 */
async function handBack(conv, set, extra = {}) {
  const first = await catchUp(conv);
  if (!first.complete) return { changed: false, complete: false, conversation: null };
  const at = new Date();
  const updated = await Conversation.findOneAndUpdate(
    { _id: conv._id, 'handoff.state': 'human_active', 'handoff.at': conv.handoff.at },
    { $set: { ...set, 'handoff.at': at }, ...extra },
    { new: true },
  ).lean();
  if (!updated) return { changed: false, complete: true, conversation: null };
  const last = await catchUp(conv, { until: at });
  if (!last.complete) logger.warn('[ai-support] a team reply written during the hand-back could not be copied; it stays on the ticket');
  return { changed: true, complete: true, conversation: updated };
}

module.exports = { syncTicket, syncConversation, catchUp, handBack, replyPage, PAGE_SIZE, MAX_PAGES };
