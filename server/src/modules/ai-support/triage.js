/**
 * Decisions that never wait for the model:
 *  - a safety emergency gets the SOS and 112 guidance at once, and an urgent handover offer;
 *  - "I want to talk to a person" gets the handover offer at once.
 * Returns null when the model should answer.
 */
const SAFETY = /\b(?:unsafe|not safe|danger|dangerous|threat(?:en(?:ed|ing)?)?|harass(?:ed|ing|ment)?|assault(?:ed)?|attack(?:ed)?|abus(?:e|ed|ive)|molest(?:ed)?|stalk(?:ed|ing)?|emergency|fire|accident|injur(?:ed|y)|bleeding|police)\b/i;
const HUMAN = /\b(?:talk|speak|chat|connect)\s+(?:to|with)\s+(?:a\s+|an\s+|the\s+)?(?:human|person|real person|agent|executive|someone|support team|customer care|team member)\b|\b(?:human|live) (?:agent|support)\b|\bcustomer care\b/i;

function triage(text, { role }) {
  const t = String(text || '');
  if (SAFETY.test(t)) {
    const sos = role === 'user' ? 'the SOS button on your job tracking screen' : 'SOS in the ServicePro app';
    return {
      type: 'escalate', category: 'complaint', priority: 'urgent', summary: 'Possible safety issue reported to the assistant',
      message: `If you are in danger, call 112 now. During an active job, use ${sos} to alert the ZappyOne team straight away. I can also raise an urgent ticket for the team.`,
    };
  }
  if (HUMAN.test(t)) {
    return {
      type: 'escalate', category: 'other', priority: 'normal', summary: 'Asked to talk to the support team',
      message: 'Sure. I can raise a ticket so a member of the ZappyOne team picks this up. Tap "Raise a ticket", or tell me a bit more first so they have the details.',
    };
  }
  return null;
}

module.exports = { triage };
