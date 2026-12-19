/**
 * What finance and ops do with payments: see them, and resolve the ones that
 * need a human.
 *
 *   needs action  = a captured payment whose side-effects failed (reconciliation)
 *                 + a refund the gateway refused (manual_required)
 *
 * Resolving never edits money silently: a retried refund goes back through the
 * one refund path, and a refund done outside the gateway is recorded with the
 * bank reference so it can be traced.
 */

const mongoose = require('mongoose');
const PaymentIntent = require('./payment-intent.model');
const Transaction = require('./transaction.model');
const paymentService = require('./payment.service');
const walletService = require('../wallet/wallet.service');
const { httpError } = require('../../core/errors');

const PAGE_SIZE = 30;
const OWNER_MODELS = { user: () => require('../user/user.model'), worker: () => require('../worker/worker.model') };
const BOOKING_REFS = {
  repair: () => require('../repair/models/booking.model').RepairBooking,
  pet: () => require('../pet/models/booking.model').PetBooking,
  helping: () => require('../helping/models/task.model').HelpingTask,
};

/** Names and booking references for a page of intents, in a fixed number of queries. */
async function enrich(intents) {
  const byKind = { user: new Set(), worker: new Set() };
  const byBooking = { repair: new Set(), pet: new Set(), helping: new Set() };
  for (const i of intents) {
    if (i.owner?.kind && byKind[i.owner.kind]) byKind[i.owner.kind].add(String(i.owner.id));
    if (i.bookingSource && i.bookingId) byBooking[i.bookingSource].add(String(i.bookingId));
  }
  const [owners, bookings] = await Promise.all([
    Promise.all(Object.entries(byKind).map(async ([kind, ids]) => (ids.size
      ? OWNER_MODELS[kind]().find({ _id: { $in: [...ids] } }).select('name phone').lean()
      : []))),
    Promise.all(Object.entries(byBooking).map(async ([src, ids]) => (ids.size
      ? BOOKING_REFS[src]().find({ _id: { $in: [...ids] } }).select('reference status').lean()
      : []))),
  ]);
  const ownerMap = new Map(owners.flat().map((o) => [String(o._id), o]));
  const bookingMap = new Map(bookings.flat().map((b) => [String(b._id), b]));
  return intents.map((i) => {
    const owner = ownerMap.get(String(i.owner?.id));
    const booking = i.bookingId ? bookingMap.get(String(i.bookingId)) : null;
    return {
      id: String(i._id),
      cfOrderId: i.cfOrderId,
      cfPaymentId: i.cfPaymentId || null,
      purpose: i.purpose,
      bookingSource: i.bookingSource || null,
      bookingId: i.bookingId ? String(i.bookingId) : null,
      bookingReference: booking?.reference || null,
      owner: { kind: i.owner?.kind, id: String(i.owner?.id || ''), name: owner?.name || null, phone: owner?.phone || null },
      amountPaise: i.amountPaise,
      breakdown: i.breakdown || null,
      status: i.status,
      refund: i.refund?.status && i.refund.status !== 'none' ? i.refund : null,
      needsReconciliation: !!i.reconciliationRequired && !i.reconciledAt,
      reconciliationReason: i.reconciliationReason || null,
      createdAt: i.createdAt,
      appliedAt: i.appliedAt || null,
    };
  });
}

const NEEDS_ACTION = {
  $or: [
    { reconciliationRequired: true, reconciledAt: { $exists: false } },
    { 'refund.status': 'manual_required' },
  ],
};

async function list({ status, purpose, source, needsAction, q, page = 1 }) {
  const filter = {};
  if (status) filter.status = status;
  if (purpose) filter.purpose = purpose;
  if (source) filter.bookingSource = source;
  if (needsAction) Object.assign(filter, NEEDS_ACTION);
  if (q) {
    const term = String(q).trim();
    if (mongoose.isValidObjectId(term)) filter.$or = [{ _id: term }, { bookingId: term }, { 'owner.id': term }];
    else filter.$or = [{ cfOrderId: term }, { cfPaymentId: term }];
  }
  const skip = (Math.max(1, Number(page)) - 1) * PAGE_SIZE;
  const [rows, total] = await Promise.all([
    PaymentIntent.find(filter).sort({ createdAt: -1 }).skip(skip).limit(PAGE_SIZE).lean(),
    PaymentIntent.countDocuments(filter),
  ]);
  return { items: await enrich(rows), total, page: Number(page), pageSize: PAGE_SIZE };
}

/** Headline numbers for the Money page. Captured money is counted net of refunds already processed. */
async function summary({ days = 7 } = {}) {
  const since = new Date(Date.now() - days * 86_400_000);
  const [captured, failed, refunds, needsAction] = await Promise.all([
    PaymentIntent.aggregate([
      { $match: { status: { $in: ['captured', 'refunded'] }, createdAt: { $gte: since } } },
      { $group: { _id: '$purpose', n: { $sum: 1 }, paise: { $sum: '$amountPaise' } } },
    ]),
    PaymentIntent.countDocuments({ status: 'failed', createdAt: { $gte: since } }),
    PaymentIntent.aggregate([
      { $match: { 'refund.status': { $in: ['requested', 'processed', 'manual_required'] }, 'refund.at': { $gte: since } } },
      { $group: { _id: '$refund.status', n: { $sum: 1 }, paise: { $sum: '$refund.amountPaise' } } },
    ]),
    PaymentIntent.countDocuments(NEEDS_ACTION),
  ]);
  const refundBy = Object.fromEntries(refunds.map((r) => [r._id, r]));
  return {
    windowDays: days,
    collectedPaise: captured.reduce((s, r) => s + r.paise, 0),
    collectedCount: captured.reduce((s, r) => s + r.n, 0),
    byPurpose: captured.map((r) => ({ purpose: r._id, count: r.n, paise: r.paise })),
    failedCount: failed,
    refundedPaise: refundBy.processed?.paise || 0,
    refundsInFlight: refundBy.requested?.n || 0,
    refundsManual: refundBy.manual_required?.n || 0,
    needsActionCount: needsAction,
  };
}

async function findByCfOrderId(cfOrderId) {
  if (!/^zpy_[a-z0-9_]{4,60}$/.test(String(cfOrderId))) throw httpError('Invalid payment reference', 400, 'BAD_REFERENCE');
  const intent = await PaymentIntent.findOne({ cfOrderId });
  if (!intent) throw httpError('Payment not found', 404, 'NOT_FOUND');
  return intent;
}

/** Ask the gateway again for a refund it refused earlier. */
async function retryRefund({ cfOrderId }) {
  const intent = await findByCfOrderId(cfOrderId);
  if (intent.refund?.status !== 'manual_required') {
    throw httpError('This payment has no failed refund to retry', 409, 'NO_FAILED_REFUND');
  }
  const out = await paymentService.refundIntent(intent, {
    amountPaise: intent.refund.amountPaise, reason: intent.refund.reason || 'Refund retry', label: 'admin_retry', ref: intent._id,
  });
  if (out.refunded) {
    await PaymentIntent.updateOne({ _id: intent._id }, { $set: { reconciledAt: new Date() } });
  }
  return out;
}

/** The money was returned outside the gateway (bank/UPI transfer); record the proof. */
async function markRefundedManually({ cfOrderId, reference, adminId }) {
  const ref = String(reference || '').trim();
  if (ref.length < 6) throw httpError('Enter the bank/UPI transfer reference (UTR)', 400, 'REFERENCE_REQUIRED');
  const intent = await PaymentIntent.findOneAndUpdate(
    { cfOrderId, 'refund.status': 'manual_required' },
    {
      $set: {
        status: 'refunded', 'refund.status': 'processed', 'refund.cfRefundId': `manual:${ref}`,
        reconciledAt: new Date(), reconciledBy: adminId,
      },
      $push: { events: { event: 'refund_manual', payload: { reference: ref, adminId: String(adminId) } } },
    },
    { new: true },
  );
  if (!intent) throw httpError('This payment is not waiting for a manual refund', 409, 'NOT_AWAITING_REFUND');
  if (intent.bookingSource && intent.bookingId) {
    const booking = await BOOKING_REFS[intent.bookingSource]().findById(intent.bookingId);
    if (booking) {
      booking.paymentStatus = intent.refund.amountPaise < intent.amountPaise
        ? (intent.bookingSource === 'repair' ? 'partial_refund' : 'partially_refunded')
        : 'refunded';
      await booking.save();
    }
  }
  return intent;
}

/** A captured payment whose side-effects failed was fixed by hand; close it. */
async function markReconciled({ cfOrderId, adminId, notes = '' }) {
  const now = new Date();
  const existing = await PaymentIntent.findOne({ cfOrderId })
    .select('purpose owner cfPaymentId reconciliationRequired reconciledAt applyingUntil applyingToken')
    .lean();
  if (!existing || !existing.reconciliationRequired || existing.reconciledAt) {
    throw httpError('Nothing to reconcile on this payment', 409, 'NOT_PENDING');
  }
  if (existing.applyingUntil && existing.applyingUntil > now) {
    throw httpError('A payment recovery attempt is currently running. Wait a moment and try again.', 409, 'APPLY_IN_PROGRESS');
  }

  // Write the durable wallet closure guard BEFORE closing the intent so even a
  // stalled worker whose lease already expired cannot credit afterward.
  const walletOpKey = existing.purpose === 'wallet_topup' && existing.cfPaymentId
    ? walletService.topupIdempotencyKey(existing.cfPaymentId)
    : null;
  let opResult = null;
  if (walletOpKey) {
    opResult = await walletService.closeOp({
      kind: existing.owner.kind,
      id: existing.owner.id,
      idempotencyKey: walletOpKey,
    });
  }

  const intent = await PaymentIntent.findOneAndUpdate(
    {
      cfOrderId,
      reconciliationRequired: true,
      reconciledAt: { $exists: false },
      $or: [{ applyingUntil: { $exists: false } }, { applyingUntil: null }, { applyingUntil: { $lte: now } }],
    },
    {
      $set: { reconciledAt: now, reconciledBy: adminId, manualReviewRequired: false },
      $unset: { applyingUntil: '', applyingToken: '', nextRetryAt: '' },
      $push: { events: { event: 'reconciled', payload: { notes, adminId: String(adminId) } } },
    },
    { new: true },
  );
  if (!intent) {
    const recheck = await PaymentIntent.findOne({ cfOrderId })
      .select('reconciliationRequired reconciledAt applyingUntil applyingToken')
      .lean();
    // Only undo our wallet guard if a brand-new worker acquired a fresh lease
    // between our pre-check and the intent update above.
    if (walletOpKey && opResult?.closed && recheck && !recheck.reconciledAt && recheck.applyingToken && recheck.applyingToken !== existing.applyingToken) {
      await walletService.reopenOp({ kind: existing.owner.kind, id: existing.owner.id, idempotencyKey: walletOpKey }).catch(() => {});
    }
    if (recheck && recheck.reconciliationRequired && !recheck.reconciledAt && recheck.applyingUntil && recheck.applyingUntil > now) {
      throw httpError('A payment recovery attempt is currently running. Wait a moment and try again.', 409, 'APPLY_IN_PROGRESS');
    }
    throw httpError('Nothing to reconcile on this payment', 409, 'NOT_PENDING');
  }
  return intent;
}

/**
 * Unified operator reconciliation for a captured wallet top-up.
 *
 * Claims the EXACT same durable idempotency key (`topup:<cfPaymentId>`) used
 * by automatic recovery in `payment.service.js`, before moving any money.
 * Whichever path wins first credits the wallet once; the other sees the
 * existing applied payment and reports it instead of crediting again.
 */
async function reconcileWalletTopup({ cfOrderId, adminId, notes = '', kind = null, id = null, amountPaise = null }) {
  const intent = await PaymentIntent.findOne({ cfOrderId });
  if (!intent) throw httpError('Payment not found', 404, 'NOT_FOUND');
  if (intent.purpose !== 'wallet_topup') {
    throw httpError('Only wallet top-up payments can be credited through wallet reconciliation', 400, 'NOT_WALLET_TOPUP');
  }
  if (intent.status !== 'captured' || !intent.cfPaymentId) {
    throw httpError('Only captured wallet top-up payments can be reconciled', 409, 'NOT_CAPTURABLE');
  }
  if (kind != null && kind !== intent.owner.kind) {
    throw httpError('Wallet owner kind does not match this payment', 400, 'OWNER_MISMATCH');
  }
  if (id != null && String(id) !== String(intent.owner.id)) {
    throw httpError('Wallet owner id does not match this payment', 400, 'OWNER_MISMATCH');
  }
  if (amountPaise != null && amountPaise !== intent.amountPaise) {
    throw httpError('Amount does not match this payment', 400, 'AMOUNT_MISMATCH');
  }

  const idempotencyKey = walletService.topupIdempotencyKey(intent.cfPaymentId);

  // Fast path: if already applied or manually reconciled, report it cleanly without crediting.
  if (intent.appliedAt || intent.reconciledAt) {
    const [existingTxn, wallet] = await Promise.all([
      Transaction.findOne({ idempotencyKey }).lean(),
      walletService.getOrCreate({ kind: intent.owner.kind, id: intent.owner.id }),
    ]);
    return {
      ok: true,
      action: intent.reconciledAt ? 'already_reconciled' : 'already_applied',
      alreadyApplied: true,
      idempotencyKey,
      transaction: existingTxn,
      wallet,
      intent,
    };
  }

  // Claim the exact same durable payment key used by automatic recovery.
  const walletRes = await walletService.apply({
    kind: intent.owner.kind,
    id: intent.owner.id,
    type: 'credit',
    amountPaise: intent.amountPaise,
    reason: Transaction.REASONS.WALLET_TOPUP,
    idempotencyKey,
    refs: { paymentIntentId: intent._id },
    description: notes || `Wallet top-up reconciled by ${adminId}`,
    metadata: { adminId: String(adminId), reconciledManually: true },
  });

  const now = new Date();
  const alreadyApplied = Boolean(walletRes.deduped);
  const eventName = alreadyApplied ? 'reconciled_existing' : 'reconciled';
  const updated = await PaymentIntent.findOneAndUpdate(
    { _id: intent._id, reconciledAt: { $exists: false } },
    {
      $set: {
        reconciledAt: now,
        reconciledBy: adminId,
        reconciliationRequired: false,
        manualReviewRequired: false,
      },
      $unset: { applyingUntil: '', applyingToken: '', nextRetryAt: '' },
      $push: { events: { event: eventName, payload: { notes, adminId: String(adminId), alreadyApplied, idempotencyKey } } },
    },
    { new: true },
  );
  // Preserve an earlier appliedAt if the automatic worker recorded it first.
  await PaymentIntent.updateOne(
    { _id: intent._id, appliedAt: { $exists: false } },
    { $set: { appliedAt: now } },
  );

  const finalIntent = updated
    ? (await PaymentIntent.findById(intent._id)) || updated
    : await PaymentIntent.findById(intent._id);

  return {
    ok: true,
    action: !updated ? 'already_reconciled' : alreadyApplied ? 'already_applied' : 'reconciled_and_credited',
    alreadyApplied: !updated || alreadyApplied,
    idempotencyKey,
    transaction: walletRes.transaction,
    wallet: walletRes.wallet,
    intent: finalIntent,
  };
}

module.exports = { list, summary, retryRefund, markRefundedManually, markReconciled, reconcileWalletTopup, findByCfOrderId };
