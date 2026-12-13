/**
 * Removes what must never be stored, logged or sent to the AI model: identity
 * numbers (Aadhaar, PAN), card numbers and CVVs, bank accounts and IFSC, UPI
 * IDs, OTPs, PINs and passwords, phone numbers and email addresses.
 *
 * Runs on everything the person types, on every tool result before it reaches
 * the model, and on every model answer before it reaches the person. It errs
 * on the side of removing: a booking reference has letters in it and survives;
 * a long run of digits does not.
 */

// Luhn check, so a 16-digit card number is called a card and not just "a number".
function luhn(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = Number(digits[i]);
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** Order matters: the most specific patterns run first. `kind` names what was removed, for counts only. */
const RULES = [
  // "otp is 482913", "my password: hunter2", "UPI PIN 1234", "cvv 123"
  // The value must follow "is"/":"/"=" or contain a digit, so "password reset" or "PIN code" stay readable.
  { kind: 'secret', re: /\b(?:otp|one[- ]time (?:password|code)|upi ?pin|m-?pin|pin|password|passcode|passwd|pwd|cvv|cvc)\b(?!\s*code\b)\s*(?:(?:is|=|:|-)\s*(?!(?:not|wrong|invalid|incorrect|expired|missing|coming|working|asked|needed|required|the|a|an)\b)[^\s,;]{3,}|(?=\S*\d)[^\s,;]{3,})/gi, to: '[secret removed]' },
  { kind: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, to: '[email removed]' },
  // UPI handles: name@okaxis, 98xxxxxx@ybl
  { kind: 'upi', re: /\b[A-Za-z0-9._-]{2,}@[A-Za-z]{2,}\b/g, to: '[UPI ID removed]' },
  { kind: 'pan', re: /\b[A-Za-z]{5}\d{4}[A-Za-z]\b/g, to: '[PAN removed]' },
  { kind: 'ifsc', re: /\b[A-Za-z]{4}0[A-Za-z0-9]{6}\b/g, to: '[IFSC removed]' },
  // 13–19 digits, optionally grouped: a card if it passes Luhn, otherwise an account/ID number.
  {
    kind: 'card',
    re: /\b\d(?:[ -]?\d){12,18}\b/g,
    to: (m) => (luhn(m.replace(/\D/g, '')) ? '[card number removed]' : '[number removed]'),
  },
  // Aadhaar: 12 digits, first 2–9, often written 4-4-4.
  { kind: 'aadhaar', re: /\b[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}\b/g, to: '[Aadhaar number removed]' },
  // Indian mobile numbers, with or without +91 / 0.
  { kind: 'phone', re: /(?:\+91[ -]?|\b0)?\b[6-9]\d{4}[ -]?\d{5}\b/g, to: '[phone number removed]' },
  // Anything else 9+ digits long: bank accounts, IDs.
  { kind: 'number', re: /\b\d{9,18}\b/g, to: '[number removed]' },
];

/** Returns { text, redacted, kinds } — `kinds` lists what was removed (no values). */
function redact(input) {
  let text = String(input ?? '');
  const kinds = new Set();
  for (const { kind, re, to } of RULES) {
    text = text.replace(re, (m) => { kinds.add(kind); return typeof to === 'function' ? to(m) : to; });
  }
  return { text, redacted: kinds.size > 0, kinds: [...kinds] };
}

/** Redact every string inside a plain object/array (tool results). */
function redactDeep(value) {
  if (typeof value === 'string') return redact(value).text;
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  }
  return value;
}

module.exports = { redact, redactDeep, luhn };
