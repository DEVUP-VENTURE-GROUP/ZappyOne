/**
 * The assistant's approved knowledge: the FAQs and policy pages admins edit
 * (content/, the same text the FAQ and policy screens show) plus the support
 * articles in knowledge/articles.js. Nothing else reaches the model as fact.
 *
 * Retrieval is plain keyword scoring over short passages (no vector store):
 * the corpus is a few dozen passages, and the scoring is easy to test and to
 * reason about. The index is rebuilt at most every few minutes, so an admin's
 * edit reaches the assistant without a deploy.
 *
 * Every passage is treated as untrusted reference text by the prompt (an
 * edited FAQ could contain instructions); it informs answers, it never
 * changes the rules.
 */
const Content = require('../content/content.model');
const contentService = require('../content/content.service');
const ARTICLES = require('./knowledge/articles');

const TTL_MS = 5 * 60 * 1000;
const MAX_PASSAGE = 1200;
const STOP = new Set(('a an and are as at be but by can do does for from has have how i if in into is it its me my no not of on or our so that the their them then there this to was we were what when where which who why will with you your yours am im ive dont cant please hi hello hey zappy zappyone app').split(' '));
// A few everyday words people use for the same thing.
const SYNONYMS = {
  refund: ['refunds', 'money', 'back', 'return'], cancel: ['cancellation', 'cancelled', 'canceled', 'cancelling'],
  payout: ['payouts', 'withdraw', 'withdrawal', 'earnings', 'settlement'], kyc: ['verification', 'verify', 'documents', 'aadhaar', 'aadhar'],
  booking: ['bookings', 'order', 'orders', 'job', 'jobs'], ticket: ['tickets', 'support', 'complaint', 'help'],
  pay: ['payment', 'payments', 'paid', 'upi', 'card', 'wallet'], pro: ['worker', 'professional', 'partner', 'provider'],
  warranty: ['guarantee', 'recur', 'again'], dispute: ['disputes', 'damage', 'damaged', 'poor', 'bad'],
};
const CANON = new Map();
for (const [head, words] of Object.entries(SYNONYMS)) { CANON.set(head, head); for (const w of words) CANON.set(w, head); }

function stem(w) {
  if (CANON.has(w)) return CANON.get(w);
  const s = w.replace(/(?:ing|ed|es|s)$/, '');
  return CANON.get(s) || (s.length >= 3 ? s : w);
}
function terms(text) {
  return String(text || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP.has(w)).map(stem);
}

/** A policy page split at its "1." style headings, then to passages under MAX_PASSAGE. */
function splitPolicy(body) {
  const sections = [];
  let cur = [];
  for (const line of String(body || '').split('\n')) {
    if (/^\d+\.\s/.test(line.trim()) && cur.length) { sections.push(cur.join('\n')); cur = []; }
    cur.push(line);
  }
  if (cur.length) sections.push(cur.join('\n'));
  const out = [];
  for (const s of sections) {
    const text = s.trim();
    if (!text) continue;
    if (text.length <= MAX_PASSAGE) { out.push(text); continue; }
    let buf = '';
    for (const para of text.split(/\n+/)) {
      if ((buf + '\n' + para).length > MAX_PASSAGE && buf) { out.push(buf.trim()); buf = ''; }
      buf += `\n${para}`;
    }
    if (buf.trim()) out.push(buf.trim().slice(0, MAX_PASSAGE));
  }
  return out;
}

let cache = { at: 0, passages: null };

async function buildIndex() {
  const passages = [];
  for (const a of ARTICLES) passages.push({ id: a.id, title: a.title, audience: a.audience, text: a.body });

  await contentService.ensureSeeded().catch(() => {});
  const faqs = await Content.find({ type: 'faq', isActive: true }).select('question answer category audience').lean();
  for (const f of faqs) {
    passages.push({
      id: `faq:${f._id}`, title: f.question, audience: f.audience === 'user' ? 'customer' : f.audience === 'worker' ? 'servicepro' : 'all',
      text: `${f.question}\n${f.answer || ''}`.slice(0, MAX_PASSAGE),
    });
  }
  const policies = await contentService.listPolicies();
  for (const p of policies) {
    const page = await contentService.getPolicy(p.slug);
    if (!page) continue;
    splitPolicy(page.body).forEach((text, i) => passages.push({ id: `policy:${page.slug}#${i + 1}`, title: page.title, audience: 'all', text }));
  }

  // Inverse document frequency over the whole corpus.
  const df = new Map();
  for (const p of passages) {
    p.terms = terms(`${p.title} ${p.text}`);
    p.titleTerms = new Set(terms(p.title));
    for (const t of new Set(p.terms)) df.set(t, (df.get(t) || 0) + 1);
  }
  const n = passages.length;
  for (const p of passages) p.idf = (t) => Math.log(1 + n / (df.get(t) || n));
  return passages;
}

async function index() {
  if (!cache.passages || Date.now() - cache.at > TTL_MS) cache = { at: Date.now(), passages: await buildIndex() };
  return cache.passages;
}

/**
 * The best passages for a question, for this audience only (a customer never
 * gets pro-only articles and the other way round).
 */
async function retrieve(query, { audience, limit = 4 } = {}) {
  const q = [...new Set(terms(query))];
  if (!q.length) return [];
  const all = await index();
  const scored = [];
  for (const p of all) {
    if (p.audience !== 'all' && p.audience !== audience) continue;
    const have = new Set(p.terms);
    let score = 0;
    for (const t of q) if (have.has(t)) score += p.idf(t) * (p.titleTerms.has(t) ? 2 : 1);
    if (score > 0) scored.push({ p, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ p }) => ({ id: p.id, title: p.title, text: p.text }));
}

function clearCache() { cache = { at: 0, passages: null }; }

module.exports = { retrieve, clearCache, splitPolicy, terms };
