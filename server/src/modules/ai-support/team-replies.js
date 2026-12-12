/**
 * While a ZappyOne team member has taken over an assistant chat (handoff.state 'human_active' or
 * 'handing_back'), the person's messages go to the support ticket (ai-support.service send). This brings
 * the team's replies the other way: each admin reply on the ticket is copied into the chat, so the person
 * reads it where they are talking.
 *
 * Who sees what:
 *   - only conversations linked to the ticket AND owned by the account that raised it (the same scope as
 *     the admin takeover);
 *   - only admin replies written inside the takeover window [teamSync.from, teamSync.until]; earlier
 *     ticket history stays on the ticket;
 *   - shown as role 'team', kind 'team_reply' ("ZappyOne team" in the app), never as the AI; the admin's
 *     id is kept on the message for the team and the audit;
 *   - redacted like every chat message, and never sent to the model (HISTORY_KINDS in ai-support.service).
 *
 * Copies are idempotent: each carries the ticket message's id, unique per conversation (message.model),
 * so two syncs at once, or a sync retried, post each reply once. A copy keeps the reply's own time.
 *
 * PROGRESS IS DURABLE. The ticket's message list is append-only, so a position in it is a stable cursor:
 * teamSync.index counts the ticket messages already examined and delivered. A catch-up resumes from it,
 * pages forward PAGE_SIZE at a time (sliced inside MongoDB; the list is never loaded whole), and advances
 * it only past messages that are in the chat. Each call does at most MAX_PAGES pages so a request stays
 * short; the next call carries on from where it stopped, so there is no ceiling on how many replies a
 * takeover can have.
 *
 * HAND-BACK NEVER LOSES A REPLY (handBack):
 *   1. begin   'human_active' -> 'handing_back', with where it goes (teamSync.backTo). The chat still
 *              behaves as taken over: messages go to the ticket, the model is never called.
 *   2. lease   one instance at a time finishes it (teamSync.lease, expires after LEASE_MS so a server
 *              that stops mid-way does not block it)
 *   3. copy    every reply in the window, up to now; if any copy fails, stop: it stays 'handing_back'
 *              and the next attempt (admin retry, the person opening or writing in the chat, the next
 *              admin reply) carries on, idempotently
 *   4. switch  to backTo.state, closing the window at the switch time (teamSync.until), only by the
 *              lease holder
 *   5. confirm copy any reply saved between step 3 and the switch. If that copy fails, the switch is
 *              REVERTED to 'handing_back' and the hand-back is not complete: it is never reported done,
 *              and the "answering again" notice is not posted, until every reply is in the chat.
 *   6. notice  posted once (systemKey), whoever finishes.
 * A reply STAMPED before the switch but SAVED after it (an admin reply in flight during the switch) is
 * inside the closed window: the save's own sync (engagement.controller -> syncTicket) copies it, and so
 * does any later catch-up, until the window is sealed (teamSync.done) SEAL_MS after the switch.
 */
const crypto = require('crypto');
const logger = require('../../core/logger');
const Conversation = require('./conversation.model');
const Message = require('./message.model');
const { redact } = require('./redact');

const { TEAM_STATES } = Conversation;
const PAGE_SIZE = 50;
const MAX_PAGES = 40; // per call; progress is saved, so the next call continues (no overall ceiling)
/** Mutable only for tests. */
const TIMING = { leaseMs: 30_000, sealMs: 10 * 60_000 };

const SupportTicket = () => require('../engagement/support-ticket.model');

/** The takeover window of a conversation, from teamSync (or, for a chat taken over before it existed, handoff). */
function windowOf(conv) {
  const s = conv?.teamSync || {};
  if (s.from) return { ticketId: s.ticketId || conv.ticketId, from: new Date(s.from), until: s.until ? new Date(s.until) : null, index: s.index || 0, legacy: false };
  if (conv?.handoff?.at && TEAM_STATES.includes(conv.handoff.state)) {
    return { ticketId: conv.ticketId, from: new Date(conv.handoff.at), until: null, index: 0, legacy: true };
  }
  return null;
}

/** How many messages the ticket has now (its append-only list), or null when it is not this owner's. */
async function ticketLength(ticketId, owner) {
  const [row] = await SupportTicket().aggregate([
    { $match: { _id: ticketId, 'raisedBy.kind': owner.kind, 'raisedBy.id': owner.id } },
    { $project: { n: { $size: { $ifNull: ['$messages', []] } } } },
  ]);
  return row ? row.n : null;
}

/** The ticket's messages at positions [skip, skip + size), only if this owner raised it. null when not theirs. */
async function rawPage(ticketId, owner, skip, size = PAGE_SIZE) {
  const [row] = await SupportTicket().aggregate([
    { $match: { _id: ticketId, 'raisedBy.kind': owner.kind, 'raisedBy.id': owner.id } },
    { $project: { page: { $slice: [{ $ifNull: ['$messages', []] }, skip, size] } } },
  ]);
  return row ? row.page : null;
}

/** Whether a ticket message is a team reply that belongs in this window. */
const inWindow = (m, w) => m.from === 'admin' && m._id && typeof m.text === 'string' && m.text.trim()
  && m.at && new Date(m.at) >= w.from && (!w.until || new Date(m.at) <= w.until);

async function copyOne(conv, m) {
  const clean = redact(m.text.slice(0, 4000));
  try {
    await Message.create({
      conversationId: conv._id, owner: conv.owner, role: 'team', kind: 'team_reply',
      text: clean.text, redacted: clean.redacted,
      author: { kind: 'admin', id: m.fromId || undefined }, ticketMessageId: m._id,
      createdAt: m.at, updatedAt: m.at,
    });
    return 'copied';
  } catch (e) {
    if (e?.code === 11000) return 'had'; // another sync copied it first, which is success
    logger.warn({ err: e.name, code: e.code }, '[ai-support] team reply copy failed');
    return 'failed';
  }
}

/**
 * Copy the page's replies that belong in the window and are not in the chat yet, in order.
 * Returns { copied, delivered }: delivered = how many leading messages of the page are fully handled
 * (stops at the first failed copy, so the cursor never moves past a reply that is not in the chat).
 */
async function copyPage(conv, w, page) {
  const wanted = page.filter((m) => inWindow(m, w));
  const have = new Set(wanted.length ? (await Message.find({ conversationId: conv._id, ticketMessageId: { $in: wanted.map((m) => m._id) } })
    .select('ticketMessageId').limit(wanted.length).lean()).map((m) => String(m.ticketMessageId)) : []);
  let copied = 0;
  let delivered = 0;
  for (const m of page) {
    if (inWindow(m, w) && !have.has(String(m._id))) {
      const r = await copyOne(conv, m);
      if (r === 'failed') break;
      if (r === 'copied') copied += 1;
    }
    delivered += 1;
  }
  if (copied) await Conversation.updateOne({ _id: conv._id }, { $inc: { messageCount: copied }, $max: { lastMessageAt: new Date() } });
  return { copied, delivered };
}

/** Save the cursor, only forward and only for this same window (a newer takeover has its own). */
function saveIndex(conv, w, index) {
  return Conversation.updateOne({ _id: conv._id, 'teamSync.from': w.from }, { $max: { 'teamSync.index': index } });
}

/** A chat taken over before teamSync existed gets one now, so its progress is kept from here on. */
async function adoptLegacy(conv, w) {
  await Conversation.updateOne({ _id: conv._id, 'teamSync.from': null }, {
    $set: { 'teamSync.ticketId': w.ticketId, 'teamSync.from': w.from, 'teamSync.until': null, 'teamSync.index': 0, 'teamSync.done': false },
  });
}

/**
 * Copy every admin reply in the conversation's window that the chat does not have yet, from the saved
 * cursor on. The conversation must already be scoped to its owner. Never throws.
 * Returns { copied, complete }: complete is true only when every reply saved so far is in the chat.
 */
async function catchUp(conv) {
  const w = windowOf(conv);
  if (!w?.ticketId) return { copied: 0, complete: true };
  let copied = 0;
  try {
    if (w.legacy) await adoptLegacy(conv, w);
    let index = w.index;
    for (let p = 0; p < MAX_PAGES; p += 1) {
      const page = await rawPage(w.ticketId, conv.owner, index);
      if (page === null) return { copied, complete: true }; // not this owner's ticket: nothing of it belongs here
      const r = await copyPage(conv, w, page);
      copied += r.copied;
      index += r.delivered;
      if (r.delivered) await saveIndex(conv, w, index);
      if (r.delivered < page.length) return { copied, complete: false };
      if (page.length < PAGE_SIZE) return { copied, complete: true };
    }
    logger.info({ pages: MAX_PAGES }, '[ai-support] team reply catch-up paused at its per-call bound; the next call continues');
    return { copied, complete: false };
  } catch (e) {
    logger.warn({ err: e.name, code: e.code }, '[ai-support] team reply catch-up failed');
    return { copied, complete: false };
  }
}

/** Conversations whose window can still receive a copy: the team has them, or a closed window not yet sealed. */
const OPEN_WINDOW = { $or: [{ 'handoff.state': { $in: TEAM_STATES } }, { 'teamSync.until': { $ne: null }, 'teamSync.done': false }] };

/** After an admin reply is SAVED: the ticket's conversations, owned by its raiser, whose window is open. Never throws. Returns copies made. */
async function syncTicket(ticket) {
  try {
    if (!ticket?._id || !ticket.raisedBy) return 0;
    const link = [{ ticketId: ticket._id }, { 'teamSync.ticketId': ticket._id }];
    if (ticket.aiConversationId) link.push({ _id: ticket.aiConversationId });
    const convs = await Conversation.find({
      $and: [{ $or: link }, OPEN_WINDOW], 'owner.kind': ticket.raisedBy.kind, 'owner.id': ticket.raisedBy.id,
    }).limit(10).lean();
    let made = 0;
    for (const c of convs) made += (await catchUp(c.ticketId || c.teamSync?.ticketId ? c : { ...c, ticketId: ticket._id })).copied;
    return made;
  } catch (e) {
    logger.warn({ err: e.name, code: e.code }, '[ai-support] team reply copy failed; it is retried when the chat is opened');
    return 0;
  }
}

/** A closed window that is fully delivered and old enough that no in-flight reply can still land: sealed. */
async function sealIfSettled(conv, complete) {
  const w = conv.teamSync;
  if (!complete || !w?.until || w.done || Date.now() - new Date(w.until).getTime() < TIMING.sealMs) return;
  await Conversation.updateOne({ _id: conv._id, 'teamSync.until': w.until, 'teamSync.done': false }, { $set: { 'teamSync.done': true } });
}

/**
 * One conversation the account owns (already loaded by owner), when it is opened or written in: bring in
 * any team reply of an open window. Returns copies made. Never throws.
 */
async function syncConversation(conv) {
  const open = TEAM_STATES.includes(conv?.handoff?.state) || (conv?.teamSync?.until && !conv.teamSync.done);
  if (!open) return 0;
  const r = await catchUp(conv);
  await sealIfSettled(conv, r.complete).catch(() => {});
  return r.copied;
}

/**
 * A team member takes the chat over: open a new window from now. The cursor starts at the ticket's current
 * length, read BEFORE the switch, so every reply saved after it is examined. A previous window not yet
 * fully delivered is carried over instead (its start and cursor), so nothing of it is lost.
 * Returns the $set for the takeover update.
 */
async function openWindow(conv, ticketId, at) {
  const prev = conv.teamSync;
  if (prev?.from && prev.until && !prev.done && String(prev.ticketId) === String(ticketId)) {
    const r = await catchUp(conv);
    if (!r.complete) {
      const now = await Conversation.findById(conv._id).select('teamSync.index').lean();
      return { 'teamSync.from': prev.from, 'teamSync.until': null, 'teamSync.index': now?.teamSync?.index || prev.index || 0, 'teamSync.done': false };
    }
  }
  const length = await ticketLength(ticketId, conv.owner);
  return {
    'teamSync.ticketId': ticketId, 'teamSync.from': at, 'teamSync.until': null, 'teamSync.index': length || 0, 'teamSync.done': false,
    'teamSync.backTo': { state: null, by: null, notice: null }, 'teamSync.lease': { owner: null, until: null },
    'teamSync.attempts': 0, 'teamSync.lastError': null,
  };
}

/** Step 1: from 'human_active' to 'handing_back' (same takeover only). A chat already handing back keeps its first target. */
async function beginHandBack(conv, backTo) {
  if (conv.handoff?.state === 'handing_back') return conv;
  if (conv.handoff?.state !== 'human_active') return null;
  const w = windowOf(conv);
  if (w?.legacy) await adoptLegacy(conv, w);
  const begun = await Conversation.findOneAndUpdate(
    { _id: conv._id, 'handoff.state': 'human_active', 'handoff.at': conv.handoff.at },
    { $set: { 'handoff.state': 'handing_back', 'teamSync.backTo': { state: backTo.state, by: backTo.by || null, notice: backTo.notice || null }, 'teamSync.attempts': 0, 'teamSync.lastError': null } },
    { new: true },
  ).lean();
  // Lost the race: another request began it (it keeps that target), or the takeover changed meanwhile.
  return begun || Conversation.findOne({ _id: conv._id, 'handoff.state': 'handing_back' }).lean();
}

/** Step 2: the lease, or null when another instance holds a live one (or the chat is not handing back). */
function takeLease(convId, owner) {
  const now = new Date();
  return Conversation.findOneAndUpdate(
    { _id: convId, 'handoff.state': 'handing_back', $or: [{ 'teamSync.lease.until': null }, { 'teamSync.lease.until': { $lt: now } }] },
    { $set: { 'teamSync.lease': { owner, until: new Date(now.getTime() + TIMING.leaseMs) }, 'teamSync.lastTryAt': now }, $inc: { 'teamSync.attempts': 1 } },
    { new: true },
  ).lean();
}

function dropLease(convId, owner, lastError) {
  return Conversation.updateOne({ _id: convId, 'teamSync.lease.owner': owner }, { $set: { 'teamSync.lease': { owner: null, until: null }, 'teamSync.lastError': lastError } }).catch(() => {});
}

/** Step 6: the notice, once per hand-back whoever finishes it. */
async function postNotice(conv) {
  const text = conv.teamSync?.backTo?.notice;
  if (!text) return;
  try {
    await Message.create({ conversationId: conv._id, owner: conv.owner, role: 'assistant', kind: 'notice', text, systemKey: `handback:${new Date(conv.teamSync.from).getTime()}` });
    await Conversation.updateOne({ _id: conv._id }, { $inc: { messageCount: 1 }, $max: { lastMessageAt: new Date() } });
  } catch (e) {
    if (e?.code !== 11000) logger.warn({ err: e.name }, '[ai-support] hand-back notice not saved');
  }
}

/** Steps 4 and 5: switch by the lease holder, confirm, or revert. */
async function switchAndConfirm(locked, owner) {
  const at = new Date();
  const back = locked.teamSync.backTo || {};
  const switched = await Conversation.findOneAndUpdate(
    { _id: locked._id, 'handoff.state': 'handing_back', 'teamSync.lease.owner': owner },
    { $set: { 'handoff.state': back.state || 'none', 'handoff.by': back.by || null, 'handoff.at': at, 'teamSync.until': at, 'teamSync.done': false, 'teamSync.lease': { owner: null, until: null }, 'teamSync.lastError': null } },
    { new: true },
  ).lean();
  if (!switched) return { switched: false };
  const last = await catchUp(switched);
  if (last.complete) return { switched: true, complete: true, conversation: switched };
  // A reply saved during the switch could not be copied: back to 'handing_back' (the team keeps the chat).
  await Conversation.updateOne(
    { _id: locked._id, 'handoff.state': back.state || 'none', 'teamSync.until': at },
    { $set: { 'handoff.state': 'handing_back', 'handoff.by': locked.handoff?.by || null, 'teamSync.until': null, 'teamSync.lastError': 'confirm_copy_failed' } },
  );
  logger.warn('[ai-support] a team reply saved during the hand-back could not be copied; the chat stays with the team until it is');
  return { switched: true, complete: false };
}

/**
 * Finish a hand-back in progress (steps 2-6). Safe to call from any instance, any number of times.
 * Returns { complete, changed, busy, state, conversation }:
 *   complete  every team reply is in the chat and it left 'handing_back' (now or earlier)
 *   changed   THIS call switched it
 *   busy      another instance is finishing it right now
 */
async function finishHandBack(convId) {
  const owner = crypto.randomUUID();
  const locked = await takeLease(convId, owner);
  if (!locked) {
    const now = await Conversation.findById(convId).lean();
    const handing = now?.handoff?.state === 'handing_back';
    return { complete: !handing, changed: false, busy: handing, state: now?.handoff?.state || 'none', conversation: now };
  }
  const first = await catchUp(locked);
  if (!first.complete) {
    await dropLease(convId, owner, 'copy_failed');
    return { complete: false, changed: false, busy: false, state: 'handing_back', conversation: null };
  }
  const done = await switchAndConfirm(locked, owner);
  if (!done.switched) {
    const now = await Conversation.findById(convId).lean();
    return { complete: now?.handoff?.state !== 'handing_back', changed: false, busy: false, state: now?.handoff?.state || 'none', conversation: now };
  }
  if (!done.complete) return { complete: false, changed: false, busy: false, state: 'handing_back', conversation: null };
  await postNotice(done.conversation);
  return { complete: true, changed: true, busy: false, state: done.conversation.handoff.state, conversation: done.conversation };
}

/**
 * Leave the team for `backTo` ({ state, by, notice }), never losing a team reply: begin, then finish.
 * Returns finishHandBack's result; { complete: true, changed: false } when the chat was not with the team.
 */
async function handBack(conv, backTo) {
  const begun = await beginHandBack(conv, backTo);
  if (!begun) return { complete: true, changed: false, busy: false, state: conv.handoff?.state || 'none', conversation: null };
  return finishHandBack(conv._id);
}

module.exports = {
  syncTicket, syncConversation, catchUp, handBack, beginHandBack, finishHandBack, openWindow, windowOf, rawPage, ticketLength,
  PAGE_SIZE, MAX_PAGES, TIMING,
};
