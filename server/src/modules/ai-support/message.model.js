const mongoose = require('mongoose');

/**
 * One message in an assistant conversation. Text is stored AFTER redaction
 * (ai-support/redact): an Aadhaar, card or bank number typed into the chat is
 * never saved, logged or sent to the model.
 *
 * kind:
 *   text             what the person wrote
 *   answer           the assistant's reply
 *   clarify          the assistant asking one question back
 *   escalation_offer the assistant suggesting the support team (the app shows "Raise a ticket")
 *   ticket           a ticket was opened or updated for this conversation
 *   unavailable      the assistant could not answer (model down, timeout); the app offers a retry
 *   notice           a system line (a person has taken over, a message went to the ticket)
 *   team_reply       a ZappyOne team member's reply on the ticket, copied in while they have taken
 *                    over the chat (role 'team'; ai-support/team-replies). Never sent to the model.
 */
const KINDS = ['text', 'answer', 'clarify', 'escalation_offer', 'ticket', 'unavailable', 'notice', 'team_reply'];
// user: the account holder; assistant: the AI (and system notices); team: a person at ZappyOne.
const ROLES = ['user', 'assistant', 'team'];

const messageSchema = new mongoose.Schema(
  {
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'AiSupportConversation', required: true },
    owner: {
      kind: { type: String, required: true },
      id: { type: mongoose.Schema.Types.ObjectId, required: true },
    },
    role: { type: String, enum: ROLES, required: true },
    kind: { type: String, enum: KINDS, required: true },
    text: { type: String, maxlength: 4000, required: true },
    redacted: { type: Boolean, default: false },
    // Knowledge the answer was written from, by title, so the person can see where it came from.
    sources: [{ _id: false, id: String, title: String }],
    // Which restricted lookups ran for this answer (names only, never their results).
    toolsUsed: [String],
    ticket: {
      id: { type: mongoose.Schema.Types.ObjectId, default: null },
      reference: { type: String, default: null },
      reused: { type: Boolean, default: false },
    },
    retryable: { type: Boolean, default: false },
    model: { type: String, default: null },
    latencyMs: { type: Number, default: null },
    // Set by the app per send, so a retried request never posts the same message twice.
    clientMessageId: { type: String, maxlength: 64, default: null },
    // The person's message an assistant reply answers.
    replyTo: { type: mongoose.Schema.Types.ObjectId, default: null },
    // A team reply: who wrote it (kept for the team and the audit; the app shows "ZappyOne team") and the
    // ticket message it copies, so the same reply is never copied twice.
    author: {
      kind: { type: String, enum: ['admin'], default: undefined },
      id: { type: mongoose.Schema.Types.ObjectId, default: undefined },
    },
    ticketMessageId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
    // A system line written once per event (the hand-back notice), keyed so two instances finishing the
    // same hand-back post it once. Never set by the app.
    systemKey: { type: String, maxlength: 80, default: undefined },
    // A notice the person can act on: 'ticket_closed' = their message could not reach the team because the
    // ticket is resolved or closed (the app offers "Open ticket" and "Raise a new ticket").
    action: { type: String, enum: ['ticket_closed', null], default: null },
    /**
     * The person's message only: where its answer is (ai-support.service send), durable so a send that is
     * interrupted (a failed save, a server restart) is finished later, once:
     *   processing    being answered by the instance holding the lease (owner, until)
     *   answer_ready  the reply is decided (`result`) but not saved yet: recovery saves it, never asks again
     *   completed     the reply is saved (replyTo points at this message)
     *   failed        could not be answered; a retry with the same clientMessageId runs it again
     * tries counts runs of this message (a retry runs it again at most MAX_TURN_TRIES times).
     */
    turn: {
      state: { type: String, enum: ['processing', 'answer_ready', 'completed', 'failed', null], default: undefined },
      owner: { type: String, default: undefined },
      until: { type: Date, default: undefined },
      tries: { type: Number, default: undefined },
      route: { type: String, enum: ['model', 'team', 'closed', null], default: undefined },
      result: { type: mongoose.Schema.Types.Mixed, default: undefined },
      error: { type: String, default: undefined },
    },
  },
  { timestamps: true },
);

// Pages are read by (createdAt, _id) within a conversation (ai-support.service messagePage): the id breaks ties.
messageSchema.index({ conversationId: 1, createdAt: 1, _id: 1 });
// One reply per message: a recovered or raced send can never post a second answer.
messageSchema.index(
  { conversationId: 1, replyTo: 1 },
  { unique: true, partialFilterExpression: { replyTo: { $type: 'objectId' } } },
);
messageSchema.index(
  { conversationId: 1, systemKey: 1 },
  { unique: true, partialFilterExpression: { systemKey: { $type: 'string' } } },
);
messageSchema.index(
  { conversationId: 1, clientMessageId: 1 },
  { unique: true, partialFilterExpression: { clientMessageId: { $type: 'string' } } },
);

messageSchema.index(
  { conversationId: 1, ticketMessageId: 1 },
  { unique: true, partialFilterExpression: { ticketMessageId: { $type: 'objectId' } } },
);

module.exports = mongoose.model('AiSupportMessage', messageSchema);
module.exports.KINDS = KINDS;
module.exports.ROLES = ROLES;
