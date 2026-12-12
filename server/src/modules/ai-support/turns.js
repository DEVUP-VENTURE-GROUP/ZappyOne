/**
 * Durable turns: the state of answering ONE message the person sent, kept on that message (message.model
 * `turn`), so a send interrupted half way (the reply could not be saved, the server restarted) is finished
 * later exactly once instead of leaving an unanswered message that a retry cannot move.
 *
 *   processing    the instance holding the lease (owner, until) is answering it
 *   answer_ready  the reply is decided and stored (`result`) but not saved as a message yet: recovery saves
 *                 that stored reply and NEVER asks the model again
 *   completed     the reply is saved (the reply's replyTo points here; unique, so never twice)
 *   failed        could not be answered; a retry with the same clientMessageId runs it again, at most
 *                 MAX_TRIES runs in all (each run may reach the model, so a retry loop is bounded)
 *
 * The lease is a random owner id and an expiry. Every write that moves a turn forward is conditional on
 * the owner, so an instance that stalled past its lease (and was overtaken by a recovery) cannot complete
 * it afterwards. LEASE.ms is longer than the longest turn (AI_SUPPORT_TURN_BUDGET_MS, at most 28 s).
 */
const crypto = require('crypto');
const Message = require('./message.model');

const LEASE = { ms: 45_000 }; // mutable only for tests
const MAX_TRIES = 3;

const newOwner = () => crypto.randomUUID();
const expiry = (now = Date.now()) => new Date(now + LEASE.ms);

/** The person's own message with this clientMessageId in this conversation, or null. */
function findSent(conversationId, clientMessageId) {
  if (!clientMessageId || typeof clientMessageId !== 'string') return null;
  return Message.findOne({ conversationId, clientMessageId: { $eq: clientMessageId }, role: 'user' }).lean();
}

/** The saved reply to a message, if any. */
const replyOf = (m) => Message.findOne({ conversationId: m.conversationId, replyTo: m._id }).lean();

/** Whether another instance is answering it right now (a live lease on an unfinished turn). */
function leaseLive(m, now = Date.now()) {
  const st = m.turn?.state;
  return (st === 'processing' || st === 'answer_ready') && m.turn.until && new Date(m.turn.until).getTime() > now;
}

/** The turn fields of a freshly saved message: being answered by `owner`. */
const fresh = (owner, route) => ({ state: 'processing', owner, until: expiry(), tries: 1, route });

/**
 * Take over an unfinished turn whose lease is gone (expired, released, failed, or never recorded).
 * A stored answer stays 'answer_ready' (it is saved, not asked for again); anything else runs again.
 * Returns the message with the new lease, or null when another instance holds a live one or it completed.
 */
function claim(m, owner) {
  const now = new Date();
  const keep = m.turn?.state === 'answer_ready' && m.turn.result;
  return Message.findOneAndUpdate(
    { _id: m._id, role: 'user', 'turn.state': { $ne: 'completed' }, $or: [{ 'turn.until': null }, { 'turn.until': { $lt: now } }] },
    keep
      ? { $set: { 'turn.owner': owner, 'turn.until': expiry(now.getTime()) } }
      : { $set: { 'turn.state': 'processing', 'turn.owner': owner, 'turn.until': expiry(now.getTime()), 'turn.error': null }, $inc: { 'turn.tries': 1 } },
    { new: true },
  ).lean();
}

/** The reply is decided: store it before saving it. False when this owner lost the lease (it must stop). */
async function ready(id, owner, result, route) {
  const r = await Message.updateOne(
    { _id: id, 'turn.owner': owner, 'turn.state': 'processing' },
    { $set: { 'turn.state': 'answer_ready', 'turn.result': result, 'turn.route': route } },
  );
  return r.matchedCount === 1;
}

/** The reply is saved: done, whoever saved it. */
function complete(id) {
  return Message.updateOne({ _id: id, 'turn.state': { $ne: 'completed' } }, { $set: { 'turn.state': 'completed', 'turn.owner': null, 'turn.until': null }, $unset: { 'turn.result': 1 } });
}

/**
 * This run failed. A stored answer keeps its state with the lease dropped (the next retry or opening the
 * chat saves it at once); otherwise the turn is marked failed (retryable). Only by the owner. Never throws.
 */
async function fail(id, owner, err) {
  try {
    await Message.updateOne({ _id: id, 'turn.owner': owner, 'turn.state': 'answer_ready' }, { $set: { 'turn.owner': null, 'turn.until': null } });
    await Message.updateOne({ _id: id, 'turn.owner': owner, 'turn.state': 'processing' }, { $set: { 'turn.state': 'failed', 'turn.owner': null, 'turn.until': null, 'turn.error': String(err?.code || err?.name || 'ERROR').slice(0, 40) } });
  } catch { /* the lease then simply expires */ }
}

/** Give the lease back without changing the state (another request is answering in this conversation). */
function release(id, owner) {
  return Message.updateOne({ _id: id, 'turn.owner': owner }, { $set: { 'turn.owner': null, 'turn.until': null } }).catch(() => {});
}

/** Unfinished turns of a conversation whose lease expired: their instance stopped. */
function stale(conversationId, now = new Date()) {
  return Message.find({ conversationId, role: 'user', 'turn.state': { $in: ['processing', 'answer_ready'] }, 'turn.until': { $lt: now } }).limit(5).lean();
}

/** An expired 'processing' turn with nothing stored: mark it failed so the app offers a retry. */
function expire(m) {
  return Message.updateOne(
    { _id: m._id, 'turn.state': 'processing', 'turn.until': { $lt: new Date() } },
    { $set: { 'turn.state': 'failed', 'turn.owner': null, 'turn.until': null, 'turn.error': 'LEASE_EXPIRED' } },
  );
}

module.exports = { findSent, replyOf, leaseLive, fresh, claim, ready, complete, fail, release, stale, expire, newOwner, LEASE, MAX_TRIES };
