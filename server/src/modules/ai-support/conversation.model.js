const mongoose = require('mongoose');

/**
 * A conversation with the ZappyOne Assistant (the AI help chat).
 *
 * `owner` is the signed-in account that started it, taken from the token and
 * never from a request: every read and write is filtered by it.
 *
 * `handoff` tracks the move to a person:
 *   none        the assistant is answering
 *   offered     the assistant suggested a ticket (category/summary/priority kept for it)
 *   creating    a ticket is being opened right now (guards a double tap)
 *   ticket_open a ticket exists (`ticketId`); the assistant still answers, never opens another
 *   human_active a team member has taken over (admin "take over" on the ticket, `by`):
 *                messages go to the open ticket, never to the model. If the ticket is
 *                resolved or closed, the assistant answers again (ai-support.service).
 *                The admin "hand back" returns it to ticket_open.
 *   handing_back the team is handing the chat back (admin "hand back", or its ticket closed), and the
 *                team's replies are still being copied in (team-replies.js). It behaves exactly like
 *                human_active (messages go to the ticket, never to the model) until every reply is
 *                in the chat; only then does it move to `teamSync.backTo.state`.
 *
 * `teamSync` is the durable record of the current or last takeover window, so a hand-back that fails
 * half way, or a server that stops mid-way, is finished later and never loses a team reply:
 *   ticketId, from      the ticket and the takeover time (replies from then on belong in the chat)
 *   until               the hand-back time (end of the window); null while the team has the chat
 *   index               how many of the ticket's messages have been examined AND delivered: a cursor
 *                       into the ticket's append-only message list, so a catch-up resumes where the
 *                       last one stopped and is never capped at a page count
 *   done                the closed window has been fully delivered and sealed (no late copy can still land)
 *   backTo              where a hand-back in progress goes: { state, by, notice }
 *   lease               { owner, until }: the one instance finishing the hand-back right now
 *   attempts, lastError, lastTryAt   progress of the hand-back, for retries and for the team
 */
const HANDOFF_STATES = ['none', 'offered', 'creating', 'ticket_open', 'human_active', 'handing_back'];
/** The states in which the team has the chat: messages go to the ticket, the model is never called. */
const TEAM_STATES = ['human_active', 'handing_back'];
const OWNER_KINDS = ['user', 'worker', 'shop', 'event_partner'];

const conversationSchema = new mongoose.Schema(
  {
    owner: {
      kind: { type: String, enum: OWNER_KINDS, required: true },
      id: { type: mongoose.Schema.Types.ObjectId, required: true },
    },
    audience: { type: String, enum: ['customer', 'servicepro'], required: true },
    title: { type: String, maxlength: 80, default: 'New conversation' },
    status: { type: String, enum: ['open', 'closed'], default: 'open' },

    handoff: {
      state: { type: String, enum: HANDOFF_STATES, default: 'none' },
      category: { type: String, default: null },
      summary: { type: String, maxlength: 200, default: null },
      priority: { type: String, enum: ['low', 'normal', 'high', 'urgent'], default: 'normal' },
      at: { type: Date, default: null },
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null }, // the team member who took over
    },
    ticketId: { type: mongoose.Schema.Types.ObjectId, ref: 'SupportTicket', default: null },
    teamSync: {
      ticketId: { type: mongoose.Schema.Types.ObjectId, default: null },
      from: { type: Date, default: null },
      until: { type: Date, default: null },
      index: { type: Number, default: 0 },
      done: { type: Boolean, default: false },
      backTo: {
        state: { type: String, enum: [...HANDOFF_STATES, null], default: null },
        by: { type: mongoose.Schema.Types.ObjectId, default: null },
        notice: { type: String, maxlength: 400, default: null },
      },
      lease: {
        owner: { type: String, default: null },
        until: { type: Date, default: null },
      },
      attempts: { type: Number, default: 0 },
      lastError: { type: String, default: null },
      lastTryAt: { type: Date, default: null },
    },

    messageCount: { type: Number, default: 0 },
    lastMessageAt: { type: Date, default: Date.now },
    // One answer at a time per conversation: a second send while this is in the future is told to wait.
    busyUntil: { type: Date, default: null },
  },
  { timestamps: true },
);

conversationSchema.index({ 'owner.kind': 1, 'owner.id': 1, lastMessageAt: -1 });

module.exports = mongoose.model('AiSupportConversation', conversationSchema);
module.exports.HANDOFF_STATES = HANDOFF_STATES;
module.exports.TEAM_STATES = TEAM_STATES;
module.exports.OWNER_KINDS = OWNER_KINDS;
