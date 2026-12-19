/**
 * Wallet Service
 * ----------------------------------------------------------------------------
 * Two invariants this service must preserve at all times:
 *
 *   1. Wallet.balancePaise == SUM(Transaction.amountPaise) for that owner
 *   2. No transaction is ever applied twice (idempotency by key)
 *
 * How:
 *   - Every credit/debit goes through `apply()`.
 *   - `apply()` first attempts to create the Transaction with the idempotency
 *     key. If the unique-key constraint trips, the operation was already done
 *     and we return the existing row — no double credit.
 *   - Then a single `findOneAndUpdate` on Wallet bumps balance + version,
 *     atomic at the document level.
 *   - If the wallet update fails (frozen / insufficient funds), we mark the
 *     transaction as `reversed` so the ledger sum still reconciles.
 *
 * Why not Mongo multi-doc transactions on every wallet write? Hot path —
 * worker earnings credit on every completion. Document-level atomicity here
 * is sufficient because the Transaction row is itself the source of truth;
 * Wallet is just a cache.
 * ----------------------------------------------------------------------------
 */

const Wallet = require('./wallet.model');
const Transaction = require('../payment/transaction.model');
const logger = require('../../core/logger');

async function getOrCreate({ kind, id }) {
  let w = await Wallet.findOne({ 'owner.kind': kind, 'owner.id': id });
  if (!w) {
    try {
      w = await Wallet.create({ owner: { kind, id }, balancePaise: 0 });
    } catch (err) {
      // Race: another request created it. Re-fetch.
      if (err.code === 11000) {
        w = await Wallet.findOne({ 'owner.kind': kind, 'owner.id': id });
      } else {
        throw err;
      }
    }
  }
  return w;
}

/**
 * Apply a wallet movement.
 *
 * @param {object}   p
 * @param {string}   p.kind         'user' | 'worker'
 * @param {ObjectId} p.id
 * @param {string}   p.type         'credit' | 'debit'
 * @param {number}   p.amountPaise  Always positive — sign is derived from `type`
 * @param {string}   p.reason       From Transaction.REASONS
 * @param {string}   p.idempotencyKey  REQUIRED for retry safety
 * @param {object}   [p.refs]       { orderId, paymentIntentId, subscriptionId }
 * @param {string}   [p.description]
 * @param {object}   [p.metadata]
 */
async function apply({
  kind, id, type, amountPaise, reason, idempotencyKey, refs = {}, description, metadata, allowDebt = false,
}) {
  if (!idempotencyKey) {
    throw Object.assign(new Error('idempotencyKey is required'), { code: 'WALLET_NO_IDEMPOTENCY' });
  }
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    throw Object.assign(new Error('amountPaise must be a positive integer'), { code: 'WALLET_BAD_AMOUNT' });
  }
  if (!['credit', 'debit'].includes(type)) {
    throw Object.assign(new Error('type must be credit or debit'), { code: 'WALLET_BAD_TYPE' });
  }

  // Bounded ring size matching $slice below on Wallet.appliedOpKeys.
  const APPLIED_KEY_RING_SIZE = 500;

  // Step 1: try to record the transaction. Unique idempotencyKey guarantees
  // at-most-once ledger row; Wallet.appliedOpKeys guarantees at-most-once
  // balance bump across crashes between ledger insert and status='succeeded'.
  const signedAmount = type === 'credit' ? amountPaise : -amountPaise;
  let txn;
  let recoveringPending = false;
  try {
    txn = await Transaction.create({
      type,
      owner: { kind, id },
      amountPaise: signedAmount,
      reason,
      refOrderId: refs.orderId,
      refHelpingTaskId: refs.helpingTaskId,
      refPaymentIntentId: refs.paymentIntentId,
      refSubscriptionId: refs.subscriptionId,
      description,
      metadata,
      idempotencyKey,
      status: 'pending',
    });
  } catch (err) {
    if (err.code === 11000) {
      const existing = await Transaction.findOne({ idempotencyKey });
      if (!existing) throw err;
      if (existing.status === 'succeeded') {
        logger.info({ idempotencyKey }, 'Wallet apply skipped - already succeeded');
        return { transaction: existing, wallet: await getOrCreate({ kind, id }), deduped: true };
      }
      if (existing.status === 'pending') {
        // Previous attempt crashed before completing. Resume safely below
        // using Wallet.appliedOpKeys so the balance moves at most once.
        logger.warn({ idempotencyKey }, 'Wallet apply recovering pending transaction');
        txn = existing;
        recoveringPending = true;
      } else {
        // 'reversed' or 'failed': do NOT report success so callers (e.g. payment
        // recovery) never mark the payment applied without a landed wallet move.
        throw Object.assign(
          new Error(`Wallet transaction ${idempotencyKey} is in terminal non-succeeded status: ${existing.status}`),
          { status: 409, code: 'WALLET_TXN_NOT_COMPLETED' },
        );
      }
    } else {
      throw err;
    }
  }

  // Step 2: bump wallet balance atomically, recording idempotencyKey in the
  // same document write so a crash before txn.status='succeeded' is recoverable
  // without double-crediting or double-debiting.
  const filter = {
    'owner.kind': kind,
    'owner.id': id,
    appliedOpKeys: { $ne: idempotencyKey },
    closedOpKeys: { $ne: idempotencyKey },
  };
  if (recoveringPending) {
    // Atomic ambiguity guard: refuse to re-apply a pending row when the bounded
    // ring is already full and may have evicted this key after balance moved.
    filter.$expr = { $lt: [{ $size: { $ifNull: ['$appliedOpKeys', []] } }, APPLIED_KEY_RING_SIZE] };
  }
  if (type === 'debit') {
    filter.isFrozen = false; // debits blocked on frozen wallets
    if (kind === 'user') {
      filter.balancePaise = { $gte: amountPaise };
    } else if (kind === 'worker' && !allowDebt) {
      filter.balancePaise = { $gte: amountPaise };
    }
  }

  const update = {
    $inc: {
      balancePaise: signedAmount,
      version: 1,
      [type === 'credit' ? 'lifetimeCreditedPaise' : 'lifetimeDebitedPaise']: amountPaise,
    },
    $push: {
      appliedOpKeys: { $each: [idempotencyKey], $slice: -APPLIED_KEY_RING_SIZE },
    },
  };

  let wallet = await Wallet.findOneAndUpdate(filter, update, { new: true });

  if (!wallet) {
    // Check whether the op was permanently closed by manual reconciliation OR
    // already landed in a prior attempt (crash before txn.status='succeeded').
    const existingWallet = await Wallet.findOne({ 'owner.kind': kind, 'owner.id': id });
    if (existingWallet?.closedOpKeys?.includes(idempotencyKey)) {
      await Transaction.updateOne({ _id: txn._id, status: 'pending' }, { $set: { status: 'reversed' } });
      throw Object.assign(
        new Error(`Wallet operation ${idempotencyKey} was closed by manual reconciliation`),
        { status: 409, code: 'WALLET_OP_CLOSED' },
      );
    }
    if (existingWallet?.appliedOpKeys?.includes(idempotencyKey)) {
      const finalized = await Transaction.findOneAndUpdate(
        { _id: txn._id, status: 'pending' },
        { $set: { status: 'succeeded', balanceAfterPaise: txn.balanceAfterPaise ?? existingWallet.balancePaise } },
        { new: true },
      ) || await Transaction.findById(txn._id);
      return { transaction: finalized, wallet: existingWallet, deduped: true };
    }
    if (recoveringPending && existingWallet && (existingWallet.appliedOpKeys?.length || 0) >= APPLIED_KEY_RING_SIZE) {
      // Ambiguous: key is absent only because ring may have evicted it after balance moved.
      throw Object.assign(
        new Error(`Pending wallet transaction ${idempotencyKey} requires manual review (appliedOpKeys ring full)`),
        { status: 409, code: 'WALLET_PENDING_AMBIGUOUS' },
      );
    }
    if (!existingWallet) {
      // Wallet didn't exist yet. Create and retry once.
      await getOrCreate({ kind, id });
      wallet = await Wallet.findOneAndUpdate(filter, update, { new: true });
      if (!wallet) {
        const afterCreate = await Wallet.findOne({ 'owner.kind': kind, 'owner.id': id });
        if (afterCreate?.closedOpKeys?.includes(idempotencyKey)) {
          await Transaction.updateOne({ _id: txn._id, status: 'pending' }, { $set: { status: 'reversed' } });
          throw Object.assign(
            new Error(`Wallet operation ${idempotencyKey} was closed by manual reconciliation`),
            { status: 409, code: 'WALLET_OP_CLOSED' },
          );
        }
        if (afterCreate?.appliedOpKeys?.includes(idempotencyKey)) {
          const finalized = await Transaction.findOneAndUpdate(
            { _id: txn._id, status: 'pending' },
            { $set: { status: 'succeeded', balanceAfterPaise: txn.balanceAfterPaise ?? afterCreate.balancePaise } },
            { new: true },
          ) || await Transaction.findById(txn._id);
          return { transaction: finalized, wallet: afterCreate, deduped: true };
        }
      }
    }
  }

  if (!wallet) {
    // Real failure (frozen / insufficient / write failure) — reverse pending row.
    await Transaction.updateOne({ _id: txn._id, status: 'pending' }, { $set: { status: 'reversed' } });
    const msg = type === 'debit'
      ? (kind === 'worker'
          ? 'Not enough balance in the wallet for this.'
          : 'Insufficient funds or wallet frozen')
      : 'Wallet credit failed - wallet document could not be created';
    throw Object.assign(new Error(msg), {
      status: 400,
      code: type === 'debit'
        ? (kind === 'worker' ? 'WALLET_HARD_LIMIT' : 'WALLET_INSUFFICIENT')
        : 'WALLET_WRITE_FAILED',
    });
  }

  // Mark transaction succeeded with the post-balance snapshot.
  const finalized = await Transaction.findOneAndUpdate(
    { _id: txn._id, status: 'pending' },
    { $set: { status: 'succeeded', balanceAfterPaise: wallet.balancePaise } },
    { new: true },
  ) || await Transaction.findById(txn._id);

  return { transaction: finalized, wallet, deduped: false };
}

async function getBalance({ kind, id }) {
  const w = await getOrCreate({ kind, id });
  return { balancePaise: w.balancePaise, currency: w.currency, isFrozen: w.isFrozen };
}

async function listTransactions({ kind, id, page = 1, limit = 50, reason }) {
  const filter = { 'owner.kind': kind, 'owner.id': id };
  if (reason) filter.reason = reason;
  const [items, total] = await Promise.all([
    Transaction.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Transaction.countDocuments(filter),
  ]);
  return { items, total, page, limit };
}

/**
 * Admin-only: reconcile a wallet's denormalized balance against the ledger.
 * Returns true if they matched, false if a correction was applied.
 */
async function reconcile({ kind, id }) {
  const agg = await Transaction.aggregate([
    {
      $match: {
        'owner.kind': kind,
        'owner.id': id,
        status: 'succeeded',
      },
    },
    { $group: { _id: null, sum: { $sum: '$amountPaise' } } },
  ]);
  const trueBalance = agg[0]?.sum || 0;
  const w = await getOrCreate({ kind, id });
  if (w.balancePaise === trueBalance) return { matched: true, balance: trueBalance };

  logger.warn(
    { kind, id, denorm: w.balancePaise, ledger: trueBalance },
    'Wallet balance mismatch - reconciling'
  );
  w.balancePaise = trueBalance;
  await w.save();
  return { matched: false, balance: trueBalance, corrected: true };
}

/**
 * Internal transfer between two principals (e.g. user refund from platform).
 * Uses two `apply()` calls, each with its own idempotency key derived from
 * a shared transferId.
 */
async function transfer({ from, to, amountPaise, reason, transferId, description }) {
  if (!transferId) throw Object.assign(new Error('transferId required'), { code: 'TRANSFER_NO_ID' });
  // Debit source first; if it fails we never credit the destination.
  if (from.kind !== 'platform') {
    await apply({
      ...from,
      type: 'debit',
      amountPaise,
      reason,
      idempotencyKey: `transfer:${transferId}:debit`,
      description,
    });
  }
  if (to.kind !== 'platform') {
    await apply({
      ...to,
      type: 'credit',
      amountPaise,
      reason,
      idempotencyKey: `transfer:${transferId}:credit`,
      description,
    });
  }
  return { ok: true };
}

/**
 * Permanently close an idempotency key on the wallet document so no in-flight
 * or future recovery worker can apply it after manual reconciliation.
 * If the key is already in `appliedOpKeys`, returns `{ closed: false, alreadyApplied: true }`.
 */
/** Canonical durable idempotency key shared by automatic and manual wallet top-up reconciliation. */
const topupIdempotencyKey = (paymentId) => `topup:${String(paymentId)}`;

async function closeOp({ kind, id, idempotencyKey }) {
  if (!idempotencyKey) throw Object.assign(new Error('idempotencyKey is required'), { code: 'WALLET_NO_IDEMPOTENCY' });
  const existingTxn = await Transaction.findOne({ idempotencyKey }).select('status').lean();
  if (existingTxn?.status === 'succeeded') return { closed: false, alreadyApplied: true };
  await getOrCreate({ kind, id });
  const updated = await Wallet.findOneAndUpdate(
    {
      'owner.kind': kind,
      'owner.id': id,
      appliedOpKeys: { $ne: idempotencyKey },
    },
    { $addToSet: { closedOpKeys: idempotencyKey } },
    { new: true },
  );
  if (updated) return { closed: true, alreadyApplied: false };
  return { closed: false, alreadyApplied: true };
}

/** Roll back `closeOp` only when manual closure aborted due to a new active claim. */
async function reopenOp({ kind, id, idempotencyKey }) {
  if (!idempotencyKey) return;
  await Wallet.updateOne(
    { 'owner.kind': kind, 'owner.id': id },
    { $pull: { closedOpKeys: idempotencyKey } },
  );
}

module.exports = {
  topupIdempotencyKey,
  getOrCreate,
  apply,
  closeOp,
  reopenOp,
  getBalance,
  listTransactions,
  reconcile,
  transfer,
};
