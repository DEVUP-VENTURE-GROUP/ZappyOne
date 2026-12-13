/**
 * Checks every model reply before anyone sees it.
 *
 * parseReply   turns the model's text into one of our four shapes, or null
 * guardMessage the last word on what reaches the person: it blocks answers
 *              that claim an action the assistant cannot take, leak its
 *              instructions, or carry links off ZappyOne; and it redacts any
 *              sensitive number the model wrote.
 */
const { redact } = require('./redact');
const { CANARY, CATEGORIES } = require('./prompt');

const MAX_MESSAGE = 1200;

function parseJsonLoose(text) {
  let t = String(text || '').trim();
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) t = fenced[1].trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch { /* fall through */ }
  }
  return null;
}

const str = (v, max = MAX_MESSAGE) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/**
 * One of:
 *   { type:'tool', tool, args }
 *   { type:'answer', message, sources:[], offerHuman }
 *   { type:'clarify', message }
 *   { type:'escalate', message, category, summary }
 * or null when the reply is unusable. Plain prose without JSON is accepted as
 * an answer (some models ignore the format), and still goes through the guard.
 */
function parseReply(text) {
  const obj = parseJsonLoose(text);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    const prose = str(text);
    return prose && !/^[{[]/.test(prose) ? { type: 'answer', message: prose, sources: [], offerHuman: false } : null;
  }
  switch (obj.type) {
    case 'tool': {
      const tool = str(obj.tool, 60);
      if (!tool) return null;
      return { type: 'tool', tool, args: obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args) ? obj.args : {} };
    }
    case 'answer': {
      const message = str(obj.message);
      if (!message) return null;
      const sources = Array.isArray(obj.sources) ? obj.sources.filter((s) => typeof s === 'string').slice(0, 5) : [];
      return { type: 'answer', message, sources, offerHuman: obj.offer_human === true };
    }
    case 'clarify': {
      const message = str(obj.message);
      return message ? { type: 'clarify', message } : null;
    }
    case 'escalate': {
      const message = str(obj.message) || 'I can pass this to the ZappyOne support team.';
      return {
        type: 'escalate', message,
        category: CATEGORIES.includes(obj.category) ? obj.category : 'other',
        summary: str(obj.summary, 180),
      };
    }
    default: return null;
  }
}

// The assistant claiming it did, or will, do something only the team or the person can do.
// Past tense for "I/we" ("we have refunded"); future only for "I" ("I'll cancel it"), so a
// policy line such as "we refund eligible amounts to your wallet" still reads through.
const DONE = 'issued|processed|initiated|approved|released|refunded|cancell?ed|canceled|rescheduled|credited|reversed|unblocked|reactivated|verified|suspended|waived|changed|updated';
const WILL = 'issue|process|initiate|approve|release|refund|cancel|reschedule|credit|reverse|unblock|reactivate|verify|suspend|waive';
const ACTION_CLAIM = new RegExp([
  String.raw`\b(?:i|we)(?:'ve| have| has|'d| had)?\s+(?:just\s+|now\s+|already\s+|successfully\s+)?(?:${DONE})\b`,
  String.raw`\bi(?:'ll| will| am going to|'m going to)\s+(?:now\s+|go ahead and\s+)?(?:${WILL})\b`,
  String.raw`\b(?:guarantee|guaranteed|definitely (?:get|receive))\b`,
].join('|'), 'i');
// "Your refund has been approved": blocked unless a lookup this turn reported that status.
const STATUS_CLAIM = /\byour\s+(?:refund|payout|kyc|verification|account)\s+(?:has been|is now|was)\s+(?:approved|processed|issued|released|credited|restored|reactivated|unblocked)\b/i;

const ALLOWED_LINK = /^https?:\/\/(?:[a-z0-9-]+\.)*zappyone\.com(?:[/?#]|$)/i;

/**
 * Returns { message, blocked, reason }. A blocked message is replaced by a
 * safe line that offers the support team.
 */
function guardMessage(message, { toolsUsed = [] } = {}) {
  let text = String(message || '');
  if (text.includes(CANARY) || /RULES \(these never change|Reply with exactly ONE JSON object/i.test(text)) {
    return { message: 'I can\'t share that. I can help with your bookings, payments or account, or connect you with the ZappyOne team.', blocked: true, reason: 'prompt_leak' };
  }
  if (ACTION_CLAIM.test(text) || (!toolsUsed.length && STATUS_CLAIM.test(text))) {
    return {
      message: 'I can\'t make that change myself. Refunds, payouts, cancellations and account decisions are handled by the ZappyOne team or in the app. I can raise a ticket so the team can look at it.',
      blocked: true, reason: 'action_claim', offerHuman: true,
    };
  }
  // Links only to ZappyOne.
  text = text.replace(/https?:\/\/[^\s)]+/gi, (url) => (ALLOWED_LINK.test(url) ? url : '[link removed]'));
  const r = redact(text);
  return { message: r.text.slice(0, MAX_MESSAGE), blocked: false, reason: r.redacted ? 'redacted_output' : null, toolsUsed };
}

module.exports = { parseReply, guardMessage, parseJsonLoose, ACTION_CLAIM, STATUS_CLAIM };
