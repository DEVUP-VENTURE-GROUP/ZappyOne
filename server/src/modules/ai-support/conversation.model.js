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
 *   human_active a team member has taken over: messages go to the ticket, not the model
 *                (set by a later admin takeover phase; the chat already honours it)
 */
const HANDOFF_STATES = ['none', 'offered', 'creating', 'ticket_open', 'human_active'];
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
    },
    ticketId: { type: mongoose.Schema.Types.ObjectId, ref: 'SupportTicket', default: null },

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
module.exports.OWNER_KINDS = OWNER_KINDS;
