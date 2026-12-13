// Opening a support ticket, one way for every caller: the support form (engagement.controller) and the AI assistant's handover (ai-support/escalation).
const SupportTicket = require('./support-ticket.model');

/** Hours until the first reply is due, by priority. */
const SLA_HOURS = { urgent: 1, high: 2, normal: 4, low: 24 };
const RAISER_KINDS = ['user', 'worker', 'shop', 'event_partner'];

/**
 * `raisedBy` must come from the signed-in account (req.auth), never from a request body.
 * Tells the ops team about the new ticket, as the form always has.
 */
async function openTicket({ raisedBy, category, subject, description, priority = 'normal', orderId, attachments = [], source = 'app', aiConversationId = null }) {
  if (!RAISER_KINDS.includes(raisedBy?.kind) || !raisedBy?.id) {
    throw Object.assign(new Error('Forbidden'), { status: 403 });
  }
  const slaHours = SLA_HOURS[priority] || SLA_HOURS.normal;
  const ticket = await SupportTicket.create({
    raisedBy: { kind: raisedBy.kind, id: raisedBy.id },
    category, subject, description, priority, attachments, source, aiConversationId,
    ...(orderId ? { orderId } : {}),
    slaDeadline: new Date(Date.now() + slaHours * 3600 * 1000),
    messages: [{ from: raisedBy.kind, fromId: raisedBy.id, text: description }],
  });
  require('./support-notify').toAdmin(ticket, description, { isNew: true });
  return ticket;
}

module.exports = { openTicket, SLA_HOURS, RAISER_KINDS };
