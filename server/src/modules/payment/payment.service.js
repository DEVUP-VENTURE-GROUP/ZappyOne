/**
 * Payment Service — Cashfree PG
 * ----------------------------------------------------------------------------
 * Flow:
 *   1. createOrderForPurpose() — backend creates Cashfree order, returns
 *      payment_session_id to frontend
 *   2. Frontend opens Cashfree Drop with payment_session_id
 *   3. On success Cashfree calls our webhook (source of truth)
 *   4. handleWebhook() applies side-effects exactly once
 *   5. Frontend may also call /verify after checkout for instant UX confirmation
 *
 * Idempotency layers:
 *   - PaymentIntent.cfOrderId is unique
 *   - PaymentIntent.appliedAt set in a single findOneAndUpdate guard
 *   - Wallet.apply uses idempotencyKey at Transaction level
 * ----------------------------------------------------------------------------
 */

const crypto = require('crypto');
const PaymentIntent = require('./payment-intent.model');
const Order = require('../order/order.model');
const Transaction = require('./transaction.model');
const cashfree = require('./cashfree.client');
const razorpay = require('./razorpay.client');
const gateway = require('./gateway');
const walletService = require('../wallet/wallet.service');
const subscriptionService = require('../subscription/subscription.service');
const payables = require('./payables');
const logger = require('../../core/logger');

/** Resolve customer details for Cashfree — phone is required by their API. */
async function resolveCustomer(owner) {
  try {
    const Model = owner.kind === 'user'
      ? require('../user/user.model')
      : require('../worker/worker.model');
    const doc = await Model.findById(owner.id).select('name phone email').lean();
    return {
      id:    String(owner.id),
      phone: doc?.phone || '9999999999',
      email: doc?.email || 'noreply@zappy.in',
      name:  doc?.name  || undefined,
    };
  } catch {
    return { id: String(owner.id), phone: '9999999999', email: 'noreply@zappy.in' };
  }
}

/**
 * Create a Cashfree order for one of three purposes.
 * Returns { paymentIntent, cfOrder } — frontend uses cfOrder.payment_session_id.
 */
async function createOrderForPurpose({ owner, purpose, planCode, amountPaise, orderId, returnUrl, bookingSource = null, bookingId = null, link = false }) {
  // Backup path: with no live gateway, say so plainly; the customer pays in cash instead.
  if (!payables.gatewayReady()) {
    throw Object.assign(new Error('Online payment is not available right now - please pay in cash after the service.'), {
      status: 503, code: 'GATEWAY_UNAVAILABLE',
    });
  }
  // Older repair clients sent the booking id as orderId.
  if (purpose === 'repair_payment' && !bookingId) bookingId = orderId;
  let resolvedAmount = amountPaise;
  let breakdown = null;
  let planId = null;
  let subscriptionId = null;
  let cfOrderIdPrefix = '';

  if (purpose === 'subscription') {
    if (!planCode) throw Object.assign(new Error('planCode required'), { status: 400, code: 'PLAN_CODE_REQUIRED' });
    const { subscription, plan } = await subscriptionService.startPurchase({ owner, planCode });
    resolvedAmount = plan.priceInPaise;
    planId = plan._id;
    subscriptionId = subscription._id;
    cfOrderIdPrefix = 'sub';
  } else if (purpose === 'dues_payment') {
    // A partner paying what they owe ZappyOne from jobs paid to them directly; the whole amount, or part of it.
    resolvedAmount = await require('../worker/dues-pay').amountFor(owner, amountPaise);
    cfOrderIdPrefix = 'due';
  } else if (purpose === 'event_advance_payment' || purpose === 'event_remaining_payment') {
    if (!bookingId) throw Object.assign(new Error('bookingId required'), { status: 400, code: 'BOOKING_ID_REQUIRED' });
    resolvedAmount = await require('../events/event-pay').amountFor({ purpose, bookingId, userId: owner.id });
    cfOrderIdPrefix = purpose === 'event_advance_payment' ? 'eva' : 'evr';
  } else if (purpose === 'wallet_topup') {
    if (!Number.isInteger(amountPaise) || amountPaise < 1000) {
      throw Object.assign(new Error('Wallet top-up minimum is ₹10'), { status: 400, code: 'TOPUP_MIN' });
    }
    cfOrderIdPrefix = 'wlt';
  } else if (purpose === 'order_payment') {
    if (!orderId) throw Object.assign(new Error('orderId required'), { status: 400, code: 'ORDER_ID_REQUIRED' });
    const order = await Order.findById(orderId).lean();
    if (!order) throw Object.assign(new Error('Order not found'), { status: 404 });
    if (String(order.userId) !== String(owner.id)) throw Object.assign(new Error('Not your order'), { status: 403 });
    if (order.payment?.status === 'paid') throw Object.assign(new Error('Order already paid'), { status: 409, code: 'ORDER_ALREADY_PAID' });
    resolvedAmount = order.pricing.total * 100;
    cfOrderIdPrefix = 'ord';
  } else if (purpose === 'repair_payment' || purpose === 'booking_payment') {
    // repair_payment is the older name for a repair booking_payment.
    bookingSource = purpose === 'repair_payment' ? 'repair' : bookingSource;
    if (!bookingId) throw Object.assign(new Error('bookingId required'), { status: 400, code: 'BOOKING_ID_REQUIRED' });
    ({ amountPaise: resolvedAmount, breakdown } = await payables.resolvePayable({ source: bookingSource, bookingId, userId: owner.id }));
    cfOrderIdPrefix = { repair: 'rpr', pet: 'pet', helping: 'hlp' }[bookingSource];
  } else {
    throw Object.assign(new Error('Unknown purpose'), { status: 400, code: 'BAD_PURPOSE' });
  }

  // Unique, URL-safe order ID we control — lets us look it up in our DB without
  // needing to store Cashfree's numeric cf_order_id alongside it.
  const cfOrderId = `zpy_${cfOrderIdPrefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

  const tags = {
    purpose,
    ownerKind: owner.kind,
    ownerId: String(owner.id),
    ...(planCode ? { planCode } : {}),
    ...(orderId  ? { orderId: String(orderId) } : {}),
    ...(bookingId ? { bookingSource, bookingId: String(bookingId) } : {}),
  };
  const gw = gateway.active();
  let cfOrder = null; let razorpayOrder = null; let paymentLink = null;
  if (link) {
    // Apps pay on Razorpay's own page (no checkout SDK in the app); only Razorpay has it here.
    if (gw !== 'razorpay') throw Object.assign(new Error('Paying from the app is not available yet. Pay from the website, or pay by UPI and tell us the reference.'), { status: 503, code: 'LINK_UNAVAILABLE' });
    paymentLink = await razorpay.createPaymentLink({ orderId: cfOrderId, amountPaise: resolvedAmount, description: purpose === 'dues_payment' ? 'ZappyOne dues' : 'ZappyOne payment', tags, callbackUrl: returnUrl });
  } else if (gw === 'razorpay') razorpayOrder = await razorpay.createOrder({ orderId: cfOrderId, amountPaise: resolvedAmount, tags });
  else cfOrder = await cashfree.createOrder({ orderId: cfOrderId, amountPaise: resolvedAmount, customer: await resolveCustomer(owner), returnUrl, tags });

  const isBooking = purpose === 'repair_payment' || purpose === 'booking_payment';
  const isEvent = purpose === 'event_advance_payment' || purpose === 'event_remaining_payment';
  const intent = await PaymentIntent.create({
    cfOrderId,
    gateway: gw,
    gatewayOrderId: razorpayOrder?.id || paymentLink?.id,
    owner,
    purpose: isBooking ? 'booking_payment' : purpose,
    planId,
    subscriptionId,
    orderId: isBooking ? null : orderId,
    bookingSource: isBooking ? bookingSource : null,
    bookingId: isBooking ? bookingId : null,
    eventBookingId: isEvent ? bookingId : null,
    amountPaise: resolvedAmount,
    // What each part of this charge pays for, so capture applies it exactly as charged.
    breakdown,
    currency: 'INR',
    status: 'created',
  });

  if (isEvent) await require('../events/event-pay').remember(purpose, bookingId, cfOrderId);

  return { paymentIntent: intent, cfOrder, razorpayOrder, paymentLink };
}

// A payment link is settled when Razorpay says the link is paid; the same exactly-once capture as every payment.
async function settleLink(intent, eventName) {
  let l;
  try { l = await razorpay.getPaymentLink(intent.gatewayOrderId); } catch {
    throw Object.assign(new Error('Could not check the payment with Razorpay'), { status: 502, code: 'GATEWAY_VERIFY_FAILED' });
  }
  const paid = l.status === 'paid' && (l.payments || []).find((p) => p.status === 'captured');
  if (!paid) return { ok: false, status: l.status || 'not_paid' };
  return capturePayment({ cfOrderId: intent.cfOrderId, cfPaymentId: String(paid.payment_id), amountPaise: paid.amount, eventName, rawPayload: { source: eventName, link: { id: l.id, status: l.status } } });
}

// The app comes back from Razorpay's page and asks whether its payment went through.
async function checkLink({ cfOrderId, owner }) {
  const intent = await PaymentIntent.findOne({ cfOrderId, 'owner.kind': owner.kind, 'owner.id': owner.id, gateway: 'razorpay' }).lean();
  if (!intent || !String(intent.gatewayOrderId || '').startsWith('plink_')) throw Object.assign(new Error('Payment not found'), { status: 404, code: 'NOT_FOUND' });
  if (intent.appliedAt) return { ok: true, action: 'already_applied' };
  return settleLink(intent, 'link.check');
}

/**
 * Handle a Cashfree webhook.
 * Cashfree event types: PAYMENT_SUCCESS_WEBHOOK, PAYMENT_FAILED_WEBHOOK,
 *   PAYMENT_USER_DROPPED_WEBHOOK, REFUND_STATUS_WEBHOOK
 */
async function handleWebhook(payload) {
  const eventType = payload?.type;
  if (!eventType) return { ok: false, reason: 'missing_type' };

  const order   = payload.data?.order;
  const payment = payload.data?.payment;

  switch (eventType) {
    case 'PAYMENT_SUCCESS_WEBHOOK': {
      if (!order?.order_id || !payment?.cf_payment_id) return { ok: false, reason: 'missing_ids' };
      return capturePayment({
        cfOrderId:   order.order_id,
        cfPaymentId: String(payment.cf_payment_id),
        amountPaise: Math.round(payment.payment_amount * 100),
        eventName:   eventType,
        rawPayload:  payload,
      });
    }
    case 'PAYMENT_FAILED_WEBHOOK':
    case 'PAYMENT_USER_DROPPED_WEBHOOK': {
      if (order?.order_id) {
        await PaymentIntent.updateOne(
          { cfOrderId: order.order_id, status: { $in: ['created', 'authorized'] } },
          {
            $set: { status: 'failed', failureReason: payment?.payment_message || eventType },
            $push: { events: { event: eventType, payload } },
          }
        );
      }
      return { ok: true, action: 'marked_failed' };
    }
    case 'REFUND_STATUS_WEBHOOK': {
      const refund = payload.data?.refund;
      if (refund?.cf_payment_id && refund.refund_status === 'SUCCESS') await markRefunded(String(refund.cf_payment_id), eventType, payload);
      return { ok: true, action: 'refund_status_recorded' };
    }
    default:
      logger.info({ eventType }, 'Cashfree webhook event ignored');
      return { ok: true, action: 'ignored' };
  }
}

// A refund the gateway has paid out: the intent, and the order or booking it paid for, read refunded (both gateways).
async function markRefunded(paymentId, eventType, payload) {
  const intent = await PaymentIntent.findOneAndUpdate(
    { cfPaymentId: paymentId },
    { $set: { status: 'refunded', 'refund.status': 'processed' }, $push: { events: { event: eventType, payload } } },
    { new: true },
  );
  if (intent?.purpose === 'order_payment' && intent.orderId) {
    await Order.updateOne({ _id: intent.orderId }, { $set: { 'payment.status': 'refunded' } });
  }
  // Reflect it on the booking so the customer sees "refunded", not "cancelled".
  if (intent?.bookingSource && intent.bookingId) {
    const booking = await payables.PAYABLES[intent.bookingSource].load(intent.bookingId);
    if (booking) {
      booking.paymentStatus = intent.refund.amountPaise < intent.amountPaise
        ? (intent.bookingSource === 'repair' ? 'partial_refund' : 'partially_refunded')
        : 'refunded';
      await booking.save();
    }
  }
}

/**
 * Handle a Razorpay webhook (signature already checked by the route).
 * Events: payment.authorized, payment.captured, order.paid, payment.failed, refund.processed.
 */
async function handleRazorpayWebhook(payload) {
  const event = payload?.event;
  const payment = payload?.payload?.payment?.entity;
  const intentOf = (orderId) => (orderId ? PaymentIntent.findOne({ gatewayOrderId: orderId, gateway: 'razorpay' }).select('cfOrderId gateway gatewayOrderId').lean() : null);
  switch (event) {
    case 'payment.authorized':
    case 'payment.captured':
    case 'order.paid': {
      const intent = await intentOf(payment?.order_id);
      if (!intent || !payment?.id) return { ok: false, reason: 'unknown_order' };
      return verifyRazorpay(intent, payment.id, null, `razorpay.${event}`);
    }
    case 'payment_link.paid': {
      const linkId = payload?.payload?.payment_link?.entity?.id;
      const intent = await intentOf(linkId);
      if (!intent) return { ok: false, reason: 'unknown_link' };
      return settleLink(intent, 'razorpay.payment_link.paid');
    }
    case 'payment.failed': {
      if (payment?.order_id) {
        await PaymentIntent.updateOne(
          { gatewayOrderId: payment.order_id, status: { $in: ['created', 'authorized'] } },
          { $set: { status: 'failed', failureReason: payment.error_description || event }, $push: { events: { event, payload: { id: payment.id, error: payment.error_code } } } },
        );
      }
      return { ok: true, action: 'marked_failed' };
    }
    case 'refund.processed': {
      const refund = payload?.payload?.refund?.entity;
      if (refund?.payment_id) await markRefunded(String(refund.payment_id), event, { id: refund.id, amount: refund.amount });
      return { ok: true, action: 'refund_status_recorded' };
    }
    default:
      return { ok: true, action: 'ignored' };
  }
}

/**
 * Apply side-effects of a successful payment exactly once.
 *
 * Atomicity: capture (`status: 'captured'`, `capturedAt`) and completion
 * (`appliedAt`) are tracked separately. Each claim receives a unique
 * `applyingToken` fencing token so a stalled worker whose lease expired
 * cannot clear or overwrite a replacement worker's lease or recovery state.
 */
const APPLY_LEASE_MS = 60 * 1000;
const MAX_AUTO_APPLY_ATTEMPTS = 8;
const MAX_RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000;
const retryBackoffMs = (attempts) => Math.min(60 * 1000 * (2 ** Math.max(0, attempts - 1)), MAX_RETRY_BACKOFF_MS);

async function claimForApply({ cfOrderId, cfPaymentId, eventName, rawPayload, now = new Date(), manualResume = false }) {
  const leaseFree = {
    $or: [{ applyingUntil: { $exists: false } }, { applyingUntil: null }, { applyingUntil: { $lte: now } }],
  };
  const applyingUntil = new Date(now.getTime() + APPLY_LEASE_MS);
  const token = crypto.randomUUID();
  const event = { event: eventName, payload: rawPayload };

  // First capture: transition from pre-capture status.
  const captured = await PaymentIntent.findOneAndUpdate(
    {
      cfOrderId,
      appliedAt: { $exists: false },
      reconciledAt: { $exists: false },
      status: { $in: ['created', 'authorized', 'expired'] },
      ...leaseFree,
    },
    {
      $set: { cfPaymentId, status: 'captured', capturedAt: now, applyingUntil, applyingToken: token },
      $inc: { applyAttempts: 1 },
      $push: { events: event },
    },
    { new: true }
  );
  if (captured) return { intent: captured, isRetry: false, token };

  // Retry: already captured, domain side-effects not yet marked applied.
  // Automatic entry points (webhooks, verify, sweep) respect backoff, manual
  // review holds, and terminal manual closure (`reconciledAt`).
  const retryFilter = {
    cfOrderId,
    appliedAt: { $exists: false },
    reconciledAt: { $exists: false },
    status: 'captured',
    $and: [
      { $or: [{ cfPaymentId }, { cfPaymentId: { $exists: false } }, { cfPaymentId: null }] },
      leaseFree,
    ],
  };
  if (!manualResume) {
    retryFilter.manualReviewRequired = { $ne: true };
    retryFilter.$and.push({
      $or: [{ nextRetryAt: { $exists: false } }, { nextRetryAt: null }, { nextRetryAt: { $lte: now } }],
    });
  }
  const retried = await PaymentIntent.findOneAndUpdate(
    retryFilter,
    {
      $set: { applyingUntil, applyingToken: token, ...(manualResume ? { manualReviewRequired: false } : {}) },
      $inc: { applyAttempts: 1 },
      $push: { events: event },
    },
    { new: true }
  );
  if (retried) return { intent: retried, isRetry: true, token };

  return { intent: null, isRetry: false, token: null };
}

async function capturePayment({ cfOrderId, cfPaymentId, amountPaise, eventName, rawPayload, manualResume = false, now = new Date() }) {
  const { intent, isRetry, token } = await claimForApply({ cfOrderId, cfPaymentId, eventName, rawPayload, now, manualResume });

  if (!intent) {
    const existing = await PaymentIntent.findOne({ cfOrderId })
      .select('status appliedAt reconciledAt applyingUntil manualReviewRequired nextRetryAt')
      .lean();
    if (existing?.reconciledAt) {
      logger.info({ cfOrderId, cfPaymentId }, 'Payment intent already manually reconciled - skipping');
      return { ok: true, action: 'already_reconciled' };
    }
    if (existing && existing.status === 'captured' && !existing.appliedAt) {
      if (!manualResume && existing.manualReviewRequired) {
        logger.warn({ cfOrderId, cfPaymentId }, 'Payment intent held for manual review - skipping automatic retry');
        return { ok: false, action: 'manual_review_required' };
      }
      if (existing.applyingUntil && existing.applyingUntil > now) {
        logger.info({ cfOrderId, cfPaymentId }, 'Payment intent is currently being applied by another worker');
        return { ok: true, action: 'in_progress' };
      }
      if (!manualResume && existing.nextRetryAt && existing.nextRetryAt > now) {
        logger.info({ cfOrderId, cfPaymentId, nextRetryAt: existing.nextRetryAt }, 'Payment intent in backoff window - skipping automatic retry');
        return { ok: false, action: 'backoff_waiting', nextRetryAt: existing.nextRetryAt };
      }
    }
    logger.info({ cfOrderId, cfPaymentId }, 'Payment intent not claimable - likely already processed');
    return { ok: true, action: 'already_applied_or_unknown' };
  }

  const effectivePaymentId = intent.cfPaymentId || cfPaymentId;

  // Amount sanity check (only needed on first capture, safe to re-check on retry).
  if (Math.abs(intent.amountPaise - amountPaise) > 100) {
    logger.error({ expected: intent.amountPaise, got: amountPaise, cfPaymentId: effectivePaymentId }, 'Amount mismatch - possible tampering');
    // Not applied, so it must not read as captured; failed status blocks any replay or sweep.
    await PaymentIntent.updateOne(
      { _id: intent._id, applyingToken: token },
      { $set: { status: 'failed', failureReason: 'amount_mismatch' }, $unset: { applyingUntil: '', applyingToken: '' } }
    );
    return { ok: false, action: 'amount_mismatch' };
  }

  let walletRes = null;
  try {
    if (intent.purpose === 'subscription') {
      await subscriptionService.activateFromPayment({
        subscriptionId: intent.subscriptionId,
        paymentIntentId: intent._id,
        cfPaymentId: effectivePaymentId,
      });
      await Transaction.create({
        type: 'credit',
        owner: { kind: 'platform', id: null },
        amountPaise: intent.amountPaise,
        reason: Transaction.REASONS.SUBSCRIPTION_REVENUE,
        refSubscriptionId: intent.subscriptionId,
        refPaymentIntentId: intent._id,
        idempotencyKey: `platform:sub:${effectivePaymentId}`,
        description: 'Subscription payment received',
      }).catch((e) => { if (e.code !== 11000) throw e; });

    } else if (intent.purpose === 'event_advance_payment' || intent.purpose === 'event_remaining_payment') {
      await require('../events/event-pay').applyPaid(intent, effectivePaymentId);

    } else if (intent.purpose === 'dues_payment') {
      await require('../worker/dues-pay').applyPaid({ owner: intent.owner, amountPaise: intent.amountPaise, paymentId: effectivePaymentId, intentId: intent._id });

    } else if (intent.purpose === 'wallet_topup') {
      walletRes = await walletService.apply({
        kind: intent.owner.kind,
        id: intent.owner.id,
        type: 'credit',
        amountPaise: intent.amountPaise,
        reason: Transaction.REASONS.WALLET_TOPUP,
        idempotencyKey: walletService.topupIdempotencyKey(effectivePaymentId),
        refs: { paymentIntentId: intent._id },
        description: 'Wallet top-up',
      });

    } else if (intent.purpose === 'order_payment') {
      const order = await Order.findById(intent.orderId);
      if (!order) {
        throw Object.assign(new Error(`Target order not found (${intent.orderId})`), { code: 'PAYMENT_TARGET_MISSING' });
      }
      if (order.payment?.status !== 'paid') {
        order.payment.status = 'paid';
        order.payment.transactionId = effectivePaymentId;
        order.payment.paidAt = new Date();
        await order.save();
      }

    } else if (intent.purpose === 'booking_payment' || intent.purpose === 'repair_payment') {
      // The webhook (or the reconcile sweep) is the only place a booking is marked paid —
      // never the client's "success" callback.
      const source = intent.bookingSource || 'repair';
      const payable = payables.PAYABLES[source];
      const targetId = intent.bookingId || intent.orderId;
      if (!payable) {
        throw Object.assign(new Error(`Unknown booking source (${source})`), { code: 'PAYMENT_TARGET_MISSING' });
      }
      const booking = await payable.load(targetId);
      if (!booking) {
        throw Object.assign(new Error(`Target ${source} booking not found (${targetId})`), { code: 'PAYMENT_TARGET_MISSING' });
      }
      // Helping tracks item-money intentIds separately, so always invoke its idempotent markPaid.
      if (source === 'helping' || !payable.isPaid(booking)) {
        payable.markPaid(booking, intent);
        if (booking.isModified()) await booking.save();
      }
      // Commission and the provider's share are booked at settlement, once the
      // work is done — booking revenue here would count it twice, and would
      // leave revenue behind if the payment is later refunded.
      if (payable.afterPaid) await payable.afterPaid(booking);
    }

    const applied = await PaymentIntent.updateOne(
      { _id: intent._id, applyingToken: token, reconciledAt: { $exists: false } },
      {
        $set: { appliedAt: new Date(), reconciliationRequired: false, manualReviewRequired: false },
        $unset: { applyingUntil: '', applyingToken: '', nextRetryAt: '' },
      }
    );
    if (!applied.matchedCount) {
      if (walletRes?.deduped) {
        logger.info({ cfOrderId: intent.cfOrderId, cfPaymentId: effectivePaymentId }, '[PAYMENT] Wallet top-up already applied via shared payment key');
        return { ok: true, action: 'already_applied', purpose: intent.purpose };
      }
      logger.warn({ cfOrderId: intent.cfOrderId, cfPaymentId: effectivePaymentId }, '[PAYMENT] Lease lost or manually closed before marking applied');
      return { ok: true, action: 'lease_lost', purpose: intent.purpose };
    }

    return { ok: true, action: isRetry ? 'applied_on_retry' : 'applied', purpose: intent.purpose };

  } catch (err) {
    // If an admin closed this intent while we were in flight, the shared
    // wallet guard blocked our credit; exit cleanly without altering state.
    if (err.code === 'WALLET_OP_CLOSED') {
      const current = await PaymentIntent.findById(intent._id).select('reconciledAt').lean();
      if (current?.reconciledAt) {
        logger.info({ cfOrderId: intent.cfOrderId, cfPaymentId: effectivePaymentId }, '[PAYMENT] Wallet op blocked by manual reconciliation');
        return { ok: true, action: 'already_reconciled', purpose: intent.purpose };
      }
    }
    // Side-effect failed after payment captured. Keep appliedAt unset, release
    // only our own lease token, schedule backoff, and escalate missing targets
    // or exhausted retries to manual review so nothing silently drops out.
    const wasFlagged = !!intent.reconciliationRequired;
    const MANUAL_ESCALATION_CODES = new Set(['PAYMENT_TARGET_MISSING', 'WALLET_PENDING_AMBIGUOUS', 'WALLET_TXN_NOT_COMPLETED', 'WALLET_OP_CLOSED']);
    const manualReview = MANUAL_ESCALATION_CODES.has(err.code) || (intent.applyAttempts || 1) >= MAX_AUTO_APPLY_ATTEMPTS;
    const nextRetryAt = manualReview ? undefined : new Date(Date.now() + retryBackoffMs(intent.applyAttempts || 1));
    logger.error({ err: err.message, code: err.code, cfPaymentId: effectivePaymentId, purpose: intent.purpose, isRetry, manualReview }, '[PAYMENT] Side-effect failed - leaving unapplied for retry');
    await PaymentIntent.updateOne(
      { _id: intent._id, applyingToken: token, reconciledAt: { $exists: false } },
      {
        $set: {
          reconciliationRequired: true,
          reconciliationReason: err.message,
          reconciliationAt: new Date(),
          manualReviewRequired: manualReview,
          ...(nextRetryAt ? { nextRetryAt } : {}),
        },
        $unset: { applyingUntil: '', applyingToken: '', ...(manualReview ? { nextRetryAt: '' } : {}) },
      }
    ).catch(() => {});

    if (!wasFlagged || (manualReview && !intent.manualReviewRequired)) {
      require('../admin/ops-alerts').raise({
        type: 'payment_reconciliation_required',
        title: manualReview ? '⚠️ Payment requires manual review' : '⚠️ Payment needs reconciliation',
        body: `${intent.purpose}, ₹${(intent.amountPaise / 100).toFixed(0)}, ${effectivePaymentId}${err.code ? ` (${err.code})` : ''}`,
        data: { cfPaymentId: effectivePaymentId, cfOrderId: intent.cfOrderId, purpose: intent.purpose, err: err.message, code: err.code, manualReview },
        urgent: true,
      }).catch(() => {});
    }
    throw err;
  }
}

/**
 * Post-checkout confirmation from frontend.
 * Cashfree doesn't return a signature on checkout — we confirm by fetching
 * payment status from the Cashfree API. Webhook remains the source of truth.
 */
// Razorpay checkout returns a signed payment id; the signature is checked, then Razorpay is asked for the payment itself before anything is applied.
async function verifyRazorpay(intent, paymentId, signature, eventName) {
  if (signature != null && !razorpay.verifyCheckoutSignature(intent.gatewayOrderId, paymentId, signature)) {
    throw Object.assign(new Error('This payment could not be verified'), { status: 400, code: 'BAD_SIGNATURE' });
  }
  let p;
  try { p = await razorpay.getPayment(paymentId); } catch (err) {
    throw Object.assign(new Error('Could not verify payment with gateway'), { status: 502, code: 'GATEWAY_VERIFY_FAILED' });
  }
  if (p.order_id !== intent.gatewayOrderId) return { ok: false, status: 'not_confirmed' };
  if (p.status === 'authorized') p = await razorpay.capture(paymentId, p.amount);
  if (p.status !== 'captured') return { ok: false, status: 'not_confirmed' };
  return capturePayment({ cfOrderId: intent.cfOrderId, cfPaymentId: String(p.id), amountPaise: p.amount, eventName, rawPayload: { source: eventName, payment: { id: p.id, status: p.status, amount: p.amount, method: p.method } } });
}

async function handleCheckoutVerification({ cfOrderId, cfPaymentId, razorpaySignature = null }) {
  const intent = await PaymentIntent.findOne({ cfOrderId }).select('cfOrderId gateway gatewayOrderId').lean();
  if (intent?.gateway === 'razorpay') {
    if (!razorpaySignature) throw Object.assign(new Error('This payment could not be verified'), { status: 400, code: 'BAD_SIGNATURE' });
    return verifyRazorpay(intent, cfPaymentId, razorpaySignature, 'manual.verify');
  }
  // Fetch all payments for this order — pick the successful one
  let payments;
  try {
    payments = await cashfree.getOrderPayments(cfOrderId);
  } catch (err) {
    throw Object.assign(new Error('Could not verify payment with gateway'), { status: 502, code: 'GATEWAY_VERIFY_FAILED' });
  }

  const successful = Array.isArray(payments)
    ? payments.find((p) => p.payment_status === 'SUCCESS' && String(p.cf_payment_id) === String(cfPaymentId))
    : null;

  if (!successful) {
    return { ok: false, status: 'not_confirmed' };
  }

  return capturePayment({
    cfOrderId,
    cfPaymentId: String(successful.cf_payment_id),
    amountPaise: Math.round(successful.payment_amount * 100),
    eventName: 'manual.verify',
    rawPayload: { source: 'checkout-verify', payment: successful },
  });
}

/**
 * Backup for a missed webhook (outage, network, misconfigured URL): ask
 * Cashfree directly about payments still pending here. A success is captured
 * through the same exactly-once path; one abandoned past the window expires.
 */
const RECONCILE_AFTER_MS = 2 * 60 * 1000;
const EXPIRE_AFTER_MS = 60 * 60 * 1000;

async function reconcilePendingIntents({ now = Date.now(), limit = 50 } = {}) {
  const nowDate = new Date(now);
  const windowStart = new Date(now - 24 * 60 * 60 * 1000);

  // First retry captured intents whose booking/wallet update never finished
  // regardless of intent creation age; skip ones already escalated to manual review
  // or still waiting for their backoff window.
  const unapplied = await PaymentIntent.find({
    status: 'captured',
    appliedAt: { $exists: false },
    reconciledAt: { $exists: false },
    manualReviewRequired: { $ne: true },
    $and: [
      { $or: [{ nextRetryAt: { $exists: false } }, { nextRetryAt: null }, { nextRetryAt: { $lte: nowDate } }] },
      { $or: [{ applyingUntil: { $exists: false } }, { applyingUntil: null }, { applyingUntil: { $lte: nowDate } }] },
    ],
  }).sort({ capturedAt: 1, createdAt: 1 }).limit(limit).lean();

  let retried = 0;
  for (const intent of unapplied) {
    if (!intent.cfPaymentId) continue;
    try {
      const r = await capturePayment({
        cfOrderId: intent.cfOrderId,
        cfPaymentId: String(intent.cfPaymentId),
        amountPaise: intent.amountPaise,
        eventName: 'reconcile.retry_apply',
        rawPayload: { source: 'reconcile_unapplied', attempt: (intent.applyAttempts || 0) + 1 },
        now: nowDate,
      });
      if (r.ok && (r.action === 'applied_on_retry' || r.action === 'applied')) retried++;
    } catch (err) {
      logger.warn({ err: err.message, cfOrderId: intent.cfOrderId }, '[PAYMENT] unapplied capture retry failed - will retry');
    }
  }

  if (!payables.gatewayReady()) return { checked: unapplied.length, captured: 0, expired: 0, retried };
  const pending = await PaymentIntent.find({
    status: 'created',
    reconciledAt: { $exists: false },
    createdAt: { $lte: new Date(now - RECONCILE_AFTER_MS), $gte: windowStart },
  }).sort({ createdAt: 1 }).limit(limit).lean();

  let captured = 0, expired = 0;
  for (const intent of pending) {
    try {
      if (intent.gateway === 'razorpay' && String(intent.gatewayOrderId || '').startsWith('plink_')) {
        const r = await settleLink(intent, 'reconcile.sweep');
        if (r.ok !== false) { captured++; continue; }
        if (now - new Date(intent.createdAt).getTime() > EXPIRE_AFTER_MS) { await PaymentIntent.updateOne({ _id: intent._id, status: 'created' }, { $set: { status: 'expired' } }); expired++; }
        continue;
      }
      if (intent.gateway === 'razorpay') {
        const paid = (await razorpay.getOrderPayments(intent.gatewayOrderId)).find((p) => p.status === 'captured' || p.status === 'authorized');
        if (paid) { const r = await verifyRazorpay(intent, paid.id, null, 'reconcile.sweep'); if (r.ok !== false) captured++; continue; }
        if (now - new Date(intent.createdAt).getTime() > EXPIRE_AFTER_MS) { await PaymentIntent.updateOne({ _id: intent._id, status: 'created' }, { $set: { status: 'expired' } }); expired++; }
        continue;
      }
      const payments = await cashfree.getOrderPayments(intent.cfOrderId);
      const ok = Array.isArray(payments) && payments.find((p) => p.payment_status === 'SUCCESS');
      if (ok) {
        await capturePayment({
          cfOrderId: intent.cfOrderId,
          cfPaymentId: String(ok.cf_payment_id),
          amountPaise: Math.round(ok.payment_amount * 100),
          eventName: 'reconcile.sweep',
          rawPayload: { source: 'reconcile', payment: ok },
        });
        captured++;
      } else if (now - new Date(intent.createdAt).getTime() > EXPIRE_AFTER_MS) {
        await PaymentIntent.updateOne({ _id: intent._id, status: 'created' }, { $set: { status: 'expired' } });
        expired++;
      }
    } catch (err) {
      logger.warn({ err: err.message, cfOrderId: intent.cfOrderId }, '[PAYMENT] reconcile check failed - will retry');
    }
  }
  return { checked: unapplied.length + pending.length, captured, expired, retried };
}

/**
 * Return a cancelled booking's online payment. Never blocks the cancellation:
 * if the gateway call fails the refund is flagged for ops instead of lost.
 */
async function refundBookingPayment({ source, bookingId, amountPaise, reason = 'Booking cancelled' }) {
  const intent = await PaymentIntent.findOne({ bookingSource: source, bookingId, status: 'captured' });
  const out = await refundIntent(intent, { amountPaise, reason, label: source, ref: bookingId });
  if (out.refunded && !out.duplicate) {
    // messaging/catalog 'payment.refunded', once per refund.
    const { KINDS } = require('../jobs/kinds');
    KINDS[source]?.model().findById(bookingId).lean()
      .then((doc) => doc && require('../messaging/facts').jobFacts(source, doc)
        .then((f) => require('../messaging/send').send('payment.refunded', { to: { kind: 'user', id: doc.userId }, ctx: { f, refundPaise: out.amountPaise }, refId: `${source}:${bookingId}:${out.amountPaise}` })))
      .catch(() => {});
  }
  return out;
}

/**
 * An event booking's refund, across its advance and remaining payments —
 * latest first, up to `amountPaise` (everything paid when omitted).
 */
async function refundEventPayments({ bookingId, amountPaise = null, reason = 'Event cancelled' }) {
  const intents = await PaymentIntent.find({ eventBookingId: bookingId, status: 'captured' }).sort({ createdAt: -1 });
  let left = amountPaise ?? intents.reduce((sum, i) => sum + (i.amountPaise || 0), 0);
  let refunded = 0;
  for (const intent of intents) {
    if (left <= 0) break;
    const r = await refundIntent(intent, { amountPaise: left, reason, label: 'event', ref: bookingId });
    const done = r.duplicate ? Math.min(left, intent.amountPaise) : (r.amountPaise || 0);
    refunded += done;
    left -= done;
  }
  return { refundedPaise: refunded };
}

/** The same for a legacy Order (dispatch failure, admin refund). */
async function refundOrderPayment({ orderId, amountPaise, reason = 'Order failed' }) {
  const intent = await PaymentIntent.findOne({ orderId, status: 'captured' });
  return refundIntent(intent, { amountPaise, reason, label: 'order', ref: orderId });
}

/** Refund a captured payment to where it came from, through the gateway that took it, once. */
async function refundIntent(intent, { amountPaise, reason, label, ref }) {
  if (!intent) return { refunded: false, reason: 'not_paid_online' };
  const amount = Math.min(amountPaise ?? intent.amountPaise, intent.amountPaise);
  if (amount <= 0) return { refunded: false, reason: 'nothing_to_refund' };
  if (intent.refund?.status === 'requested' || intent.refund?.status === 'processed') return { refunded: true, duplicate: true };

  const refundId = `rf_${intent._id}`;
  try {
    const res = intent.gateway === 'razorpay'
      ? await razorpay.createRefund({ paymentId: intent.cfPaymentId, amountPaise: amount, refundId, note: reason.slice(0, 100) })
      : await cashfree.createRefund({ orderId: intent.cfOrderId, amountPaise: amount, refundId, note: reason.slice(0, 100) });
    await PaymentIntent.updateOne({ _id: intent._id }, {
      $set: { refund: { status: 'requested', amountPaise: amount, cfRefundId: res?.cf_refund_id || res?.id || refundId, reason, at: new Date() } },
    });
    return { refunded: true, amountPaise: amount };
  } catch (err) {
    await PaymentIntent.updateOne({ _id: intent._id }, {
      $set: {
        refund: { status: 'manual_required', amountPaise: amount, reason, at: new Date() },
        reconciliationRequired: true, reconciliationReason: `refund failed: ${err.message}`, reconciliationAt: new Date(),
      },
    });
    require('../admin/ops-alerts').raise({
      type: 'refund_manual_required',
      title: 'Refund needs manual action',
      body: `${label}, ₹${(amount / 100).toFixed(0)}, ${intent.cfOrderId}`,
      data: { cfOrderId: intent.cfOrderId, source: label, ref: String(ref) },
      urgent: true,
    }).catch(() => {});
    return { refunded: false, reason: 'manual_required' };
  }
}

/**
 * Explicit operator-only resume for a captured payment held in backoff or
 * manual review after reconciliation. Records the actor in the audit events.
 */
async function resumePaymentIntent({ cfOrderId, actorId = null, note = '' }) {
  if (!cfOrderId) throw Object.assign(new Error('cfOrderId required'), { status: 400, code: 'BAD_REQUEST' });
  const intent = await PaymentIntent.findOne({ cfOrderId }).select('cfOrderId cfPaymentId amountPaise status appliedAt reconciledAt').lean();
  if (!intent) throw Object.assign(new Error('Payment intent not found'), { status: 404, code: 'NOT_FOUND' });
  if (intent.reconciledAt) {
    throw Object.assign(new Error('This payment was already closed manually and cannot be resumed'), { status: 409, code: 'ALREADY_RECONCILED' });
  }
  if (intent.appliedAt) return { ok: true, action: 'already_applied' };
  if (intent.status !== 'captured' || !intent.cfPaymentId) {
    throw Object.assign(new Error('Only captured payments can be resumed'), { status: 409, code: 'NOT_RESUMABLE' });
  }
  return capturePayment({
    cfOrderId: intent.cfOrderId,
    cfPaymentId: String(intent.cfPaymentId),
    amountPaise: intent.amountPaise,
    eventName: 'admin.resume',
    rawPayload: { source: 'operator_resume', actorId: actorId ? String(actorId) : null, note },
    manualResume: true,
  });
}

module.exports = {
  handleRazorpayWebhook,
  checkLink,
  createOrderForPurpose,
  handleWebhook,
  handleCheckoutVerification,
  reconcilePendingIntents,
  resumePaymentIntent,
  refundBookingPayment,
  refundEventPayments,
  refundOrderPayment,
  // For admin tooling (retrying a refund that failed at the gateway) — the one refund path.
  refundIntent,
};
