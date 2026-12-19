// Covers payment capture recovery invariants:
//   - crash before wallet write, after pending ledger insert, after balance bump
//   - reversed/failed wallet row never marks payment applied
//   - missing target order/booking stays unresolved and escalates to manual review
//   - unapplied captures older than 24h remain recoverable with backoff
//   - expired worker lease cannot clear or finish replacement worker's claim
const mongoose = require('mongoose');
const { startMongo, stopMongo } = require('./helpers');
const PaymentIntent = require('../src/modules/payment/payment-intent.model');
const Order = require('../src/modules/order/order.model');
const Wallet = require('../src/modules/wallet/wallet.model');
const Transaction = require('../src/modules/payment/transaction.model');
const walletService = require('../src/modules/wallet/wallet.service');
const payments = require('../src/modules/payment/payment.service');
const paymentAdmin = require('../src/modules/payment/payment-admin.service');

jest.setTimeout(60000);
beforeAll(async () => {
  await startMongo();
  await Transaction.init();
  await PaymentIntent.init();
  await Wallet.init();
});
afterAll(stopMongo);

const webhook = (orderId, paymentId, rupees) => ({
  type: 'PAYMENT_SUCCESS_WEBHOOK',
  data: { order: { order_id: orderId }, payment: { cf_payment_id: paymentId, payment_amount: rupees } },
});

test('wallet top-up: crash before wallet apply respects backoff, then retries and credits once', async () => {
  const userId = new mongoose.Types.ObjectId();
  await PaymentIntent.create({
    cfOrderId: 'zpy_rec_wallet_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 25000,
    status: 'created',
  });

  const applySpy = jest.spyOn(walletService, 'apply').mockRejectedValueOnce(new Error('transient_wallet_failure'));
  await expect(payments.handleWebhook(webhook('zpy_rec_wallet_1', 'cf_rec_1', 250))).rejects.toThrow('transient_wallet_failure');
  applySpy.mockRestore();

  const afterFail = await PaymentIntent.findOne({ cfOrderId: 'zpy_rec_wallet_1' }).lean();
  expect(afterFail.status).toBe('captured');
  expect(afterFail.capturedAt).toBeTruthy();
  expect(afterFail.appliedAt).toBeUndefined();
  expect(afterFail.applyingUntil).toBeUndefined();
  expect(afterFail.applyingToken).toBeUndefined();
  expect(afterFail.nextRetryAt).toBeTruthy();
  expect(afterFail.reconciliationRequired).toBe(true);
  expect(afterFail.manualReviewRequired).toBe(false);

  // Backoff window respected: immediate sweep does not retry yet.
  const immediate = await payments.reconcilePendingIntents({ now: Date.now() });
  expect(immediate.retried).toBe(0);

  // Once backoff elapses, sweep retries and credits once.
  const sweep = await payments.reconcilePendingIntents({ now: Date.now() + 2 * 60 * 1000 });
  expect(sweep.retried).toBeGreaterThanOrEqual(1);

  const afterSweep = await PaymentIntent.findOne({ cfOrderId: 'zpy_rec_wallet_1' }).lean();
  expect(afterSweep.appliedAt).toBeTruthy();
  expect(afterSweep.reconciliationRequired).toBe(false);

  const replay = await payments.handleWebhook(webhook('zpy_rec_wallet_1', 'cf_rec_1', 250));
  expect(replay).toMatchObject({ ok: true, action: 'already_applied_or_unknown' });

  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(25000);
  expect(await Transaction.find({ idempotencyKey: 'topup:cf_rec_1', status: 'succeeded' }).lean()).toHaveLength(1);
});

test('wallet top-up: crash after pending ledger insert (before balance bump) credits once on retry', async () => {
  const userId = new mongoose.Types.ObjectId();
  const intent = await PaymentIntent.create({
    cfOrderId: 'zpy_rec_pending_1',
    cfPaymentId: 'cf_rec_pending_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 18000,
    status: 'captured',
    capturedAt: new Date(Date.now() - 120000),
  });

  // Simulate crash right after Transaction.create(status: 'pending'), before Wallet update.
  await Transaction.create({
    type: 'credit',
    owner: { kind: 'user', id: userId },
    amountPaise: 18000,
    reason: Transaction.REASONS.WALLET_TOPUP,
    refPaymentIntentId: intent._id,
    idempotencyKey: 'topup:cf_rec_pending_1',
    status: 'pending',
  });

  const sweep = await payments.reconcilePendingIntents();
  expect(sweep.retried).toBeGreaterThanOrEqual(1);

  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(18000);
  const txns = await Transaction.find({ idempotencyKey: 'topup:cf_rec_pending_1' }).lean();
  expect(txns).toHaveLength(1);
  expect(txns[0].status).toBe('succeeded');
  expect((await PaymentIntent.findById(intent._id).lean()).appliedAt).toBeTruthy();
});

test('wallet top-up: crash after balance bump (before succeeded flip) finalizes without double credit', async () => {
  const userId = new mongoose.Types.ObjectId();
  const intent = await PaymentIntent.create({
    cfOrderId: 'zpy_rec_wallet_2',
    cfPaymentId: 'cf_rec_2',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 15000,
    status: 'captured',
    capturedAt: new Date(Date.now() - 120000),
  });

  await Transaction.create({
    type: 'credit',
    owner: { kind: 'user', id: userId },
    amountPaise: 15000,
    reason: Transaction.REASONS.WALLET_TOPUP,
    refPaymentIntentId: intent._id,
    idempotencyKey: 'topup:cf_rec_2',
    status: 'pending',
  });
  await Wallet.create({
    owner: { kind: 'user', id: userId },
    balancePaise: 15000,
    lifetimeCreditedPaise: 15000,
    version: 1,
    appliedOpKeys: ['topup:cf_rec_2'],
  });

  const sweep = await payments.reconcilePendingIntents();
  expect(sweep.retried).toBeGreaterThanOrEqual(1);

  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(15000);
  const txns = await Transaction.find({ idempotencyKey: 'topup:cf_rec_2' }).lean();
  expect(txns).toHaveLength(1);
  expect(txns[0].status).toBe('succeeded');
  expect((await PaymentIntent.findById(intent._id).lean()).appliedAt).toBeTruthy();
});

test('wallet top-up: reversed ledger row never marks payment applied', async () => {
  const userId = new mongoose.Types.ObjectId();
  const intent = await PaymentIntent.create({
    cfOrderId: 'zpy_rec_rev_1',
    cfPaymentId: 'cf_rec_rev_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 12000,
    status: 'captured',
    capturedAt: new Date(),
  });
  await Transaction.create({
    type: 'credit',
    owner: { kind: 'user', id: userId },
    amountPaise: 12000,
    reason: Transaction.REASONS.WALLET_TOPUP,
    refPaymentIntentId: intent._id,
    idempotencyKey: 'topup:cf_rec_rev_1',
    status: 'reversed',
  });

  await expect(payments.handleWebhook(webhook('zpy_rec_rev_1', 'cf_rec_rev_1', 120))).rejects.toThrow(/non-succeeded/);
  const after = await PaymentIntent.findById(intent._id).lean();
  expect(after.appliedAt).toBeUndefined();
  expect(after.reconciliationRequired).toBe(true);
});

test('missing target order keeps intent unresolved and escalates to manual review', async () => {
  const missingOrderId = new mongoose.Types.ObjectId();
  const intent = await PaymentIntent.create({
    cfOrderId: 'zpy_rec_missing_1',
    cfPaymentId: 'cf_rec_missing_1',
    owner: { kind: 'user', id: new mongoose.Types.ObjectId() },
    purpose: 'order_payment',
    orderId: missingOrderId,
    amountPaise: 50000,
    status: 'captured',
    capturedAt: new Date(),
  });

  await expect(payments.handleWebhook(webhook('zpy_rec_missing_1', 'cf_rec_missing_1', 500))).rejects.toThrow(/Target order not found/);
  const after = await PaymentIntent.findById(intent._id).lean();
  expect(after.appliedAt).toBeUndefined();
  expect(after.reconciliationRequired).toBe(true);
  expect(after.manualReviewRequired).toBe(true);
  expect(after.nextRetryAt).toBeUndefined();
});

test('unapplied capture older than 24 hours is still recovered by sweep', async () => {
  const userId = new mongoose.Types.ObjectId();
  const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const order = await Order.create({
    userId,
    service: 'screen_replacement',
    pickupLocation: { address: '123 Main Rd', coordinates: [78.38, 17.44] },
    pricing: { basePrice: 500, total: 500 },
    payment: { method: 'upi', status: 'pending' },
  });
  const intent = await PaymentIntent.create({
    cfOrderId: 'zpy_rec_old_1',
    cfPaymentId: 'cf_rec_old_1',
    owner: { kind: 'user', id: userId },
    purpose: 'order_payment',
    orderId: order._id,
    amountPaise: 50000,
    status: 'captured',
    capturedAt: oldDate,
    createdAt: oldDate,
  });

  const sweep = await payments.reconcilePendingIntents();
  expect(sweep.retried).toBeGreaterThanOrEqual(1);

  expect((await Order.findById(order._id).lean()).payment.status).toBe('paid');
  expect((await PaymentIntent.findById(intent._id).lean()).appliedAt).toBeTruthy();
});

test('expired worker cannot overwrite or clear replacement worker lease', async () => {
  const userId = new mongoose.Types.ObjectId();
  await PaymentIntent.create({
    cfOrderId: 'zpy_rec_lease_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 9000,
    status: 'created',
  });

  let releaseWorker1;
  const worker1Paused = new Promise((resolve) => { releaseWorker1 = resolve; });
  let worker1Entered;
  const worker1Ready = new Promise((resolve) => { worker1Entered = resolve; });

  const realApply = walletService.apply;
  const spy = jest.spyOn(walletService, 'apply').mockImplementationOnce(async () => {
    worker1Entered();
    await worker1Paused;
    throw new Error('late_worker1_error');
  });

  const w1Promise = payments.handleWebhook(webhook('zpy_rec_lease_1', 'cf_rec_lease_1', 90));
  await worker1Ready;

  // Simulate Worker 1 stalling past lease expiry.
  await PaymentIntent.updateOne({ cfOrderId: 'zpy_rec_lease_1' }, { $set: { applyingUntil: new Date(Date.now() - 1000) } });

  // Worker 2 takes over with a fresh token and succeeds.
  spy.mockImplementationOnce(realApply);
  const w2Result = await payments.handleWebhook(webhook('zpy_rec_lease_1', 'cf_rec_lease_1', 90));
  expect(w2Result).toMatchObject({ ok: true, action: 'applied_on_retry' });

  const afterW2 = await PaymentIntent.findOne({ cfOrderId: 'zpy_rec_lease_1' }).lean();
  expect(afterW2.appliedAt).toBeTruthy();
  expect(afterW2.reconciliationRequired).toBe(false);

  // Worker 1 resumes and throws — its error handler must NOT clobber Worker 2's completed state.
  releaseWorker1();
  await expect(w1Promise).rejects.toThrow('late_worker1_error');
  spy.mockRestore();

  const finalIntent = await PaymentIntent.findOne({ cfOrderId: 'zpy_rec_lease_1' }).lean();
  expect(finalIntent.appliedAt).toEqual(afterW2.appliedAt);
  expect(finalIntent.reconciliationRequired).toBe(false);
  expect((await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean()).balancePaise).toBe(9000);
});

test('wallet top-up: evicted pending key with full 500-key ring does not double-credit and escalates', async () => {
  const userId = new mongoose.Types.ObjectId();
  const intent = await PaymentIntent.create({
    cfOrderId: 'zpy_rec_evicted_1',
    cfPaymentId: 'cf_rec_evicted_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 20000,
    status: 'captured',
    capturedAt: new Date(),
  });
  await Transaction.create({
    type: 'credit',
    owner: { kind: 'user', id: userId },
    amountPaise: 20000,
    reason: Transaction.REASONS.WALLET_TOPUP,
    refPaymentIntentId: intent._id,
    idempotencyKey: 'topup:cf_rec_evicted_1',
    status: 'pending',
  });
  // Balance already reflects the 20000 credit, but 500 newer ops evicted its key.
  await Wallet.create({
    owner: { kind: 'user', id: userId },
    balancePaise: 20000,
    lifetimeCreditedPaise: 20000,
    version: 501,
    appliedOpKeys: Array.from({ length: 500 }, (_, i) => `later_op:${i}`),
  });

  await expect(payments.handleWebhook(webhook('zpy_rec_evicted_1', 'cf_rec_evicted_1', 200)))
    .rejects.toThrow(/manual review/i);

  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(20000);
  const txn = await Transaction.findOne({ idempotencyKey: 'topup:cf_rec_evicted_1' }).lean();
  expect(txn.status).toBe('pending');
  const afterIntent = await PaymentIntent.findById(intent._id).lean();
  expect(afterIntent.appliedAt).toBeUndefined();
  expect(afterIntent.reconciliationRequired).toBe(true);
  expect(afterIntent.manualReviewRequired).toBe(true);
});

test('duplicate webhooks respect backoff and manual review; operator resume runs once', async () => {
  const userId = new mongoose.Types.ObjectId();
  await PaymentIntent.create({
    cfOrderId: 'zpy_rec_hold_1',
    cfPaymentId: 'cf_rec_hold_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 11000,
    status: 'captured',
    capturedAt: new Date(),
    nextRetryAt: new Date(Date.now() + 5 * 60 * 1000),
  });

  const duringBackoff = await payments.handleWebhook(webhook('zpy_rec_hold_1', 'cf_rec_hold_1', 110));
  expect(duringBackoff).toMatchObject({ ok: false, action: 'backoff_waiting' });
  expect(await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean()).toBeNull();

  // Place under manual review hold — duplicate webhook must still be blocked.
  await PaymentIntent.updateOne(
    { cfOrderId: 'zpy_rec_hold_1' },
    { $set: { manualReviewRequired: true }, $unset: { nextRetryAt: '' } }
  );
  const duringManual = await payments.handleWebhook(webhook('zpy_rec_hold_1', 'cf_rec_hold_1', 110));
  expect(duringManual).toMatchObject({ ok: false, action: 'manual_review_required' });
  expect(await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean()).toBeNull();

  // Authorized operator resume runs once and clears the hold.
  const actorId = new mongoose.Types.ObjectId();
  const resumed = await payments.resumePaymentIntent({ cfOrderId: 'zpy_rec_hold_1', actorId, note: 'Verified with ops' });
  expect(resumed).toMatchObject({ ok: true, action: 'applied_on_retry' });
  expect((await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean()).balancePaise).toBe(11000);

  // Second resume is a safe no-op.
  const secondResume = await payments.resumePaymentIntent({ cfOrderId: 'zpy_rec_hold_1', actorId, note: 'Repeat click' });
  expect(secondResume).toMatchObject({ ok: true, action: 'already_applied' });
  expect((await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean()).balancePaise).toBe(11000);
});

test('manual reconciliation is terminal: sweep, webhook, and resume do not double-credit', async () => {
  const userId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  await PaymentIntent.create({
    cfOrderId: 'zpy_rec_closed_1',
    cfPaymentId: 'cf_rec_closed_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 1500,
    status: 'captured',
    capturedAt: new Date(Date.now() - 120000),
    reconciliationRequired: true,
    reconciliationReason: 'transient failure',
    manualReviewRequired: true,
  });

  // Admin credits the ₹15.00 wallet manually and closes the reconciliation record.
  await walletService.apply({
    kind: 'user',
    id: userId,
    type: 'credit',
    amountPaise: 1500,
    reason: Transaction.REASONS.ADMIN_ADJUSTMENT_CREDIT,
    idempotencyKey: 'admin:manual:zpy_rec_closed_1',
    description: 'Manual reconciliation',
  });
  await paymentAdmin.markReconciled({ cfOrderId: 'zpy_rec_closed_1', adminId, notes: 'Credited manually' });

  // Sweep, webhook replay, and explicit resume must all stop.
  const sweep = await payments.reconcilePendingIntents();
  expect(sweep.retried).toBe(0);
  const replay = await payments.handleWebhook(webhook('zpy_rec_closed_1', 'cf_rec_closed_1', 15));
  expect(replay).toMatchObject({ ok: true, action: 'already_reconciled' });
  await expect(payments.resumePaymentIntent({ cfOrderId: 'zpy_rec_closed_1', actorId: adminId, note: 'Should fail' }))
    .rejects.toMatchObject({ status: 409, code: 'ALREADY_RECONCILED' });

  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(1500);
});

test('manual closure rejects active lease and prevents a stalled worker from crediting with real wallet writes', async () => {
  const userId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  await PaymentIntent.create({
    cfOrderId: 'zpy_rec_conc_1',
    cfPaymentId: 'cf_rec_conc_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 1500,
    status: 'captured',
    capturedAt: new Date(Date.now() - 120000),
    reconciliationRequired: true,
  });

  let releaseWorker;
  const paused = new Promise((resolve) => { releaseWorker = resolve; });
  let entered;
  const ready = new Promise((resolve) => { entered = resolve; });

  const realApply = walletService.apply;
  const spy = jest.spyOn(walletService, 'apply').mockImplementationOnce(async (args) => {
    entered();
    await paused;
    return realApply(args);
  });

  const workerPromise = payments.handleWebhook(webhook('zpy_rec_conc_1', 'cf_rec_conc_1', 15));
  await ready;

  // Active lease blocks admin closure.
  await expect(paymentAdmin.markReconciled({ cfOrderId: 'zpy_rec_conc_1', adminId, notes: 'Too early' }))
    .rejects.toMatchObject({ status: 409, code: 'APPLY_IN_PROGRESS' });

  // Lease expires: admin credits ₹15.00 manually and closes the intent.
  await PaymentIntent.updateOne({ cfOrderId: 'zpy_rec_conc_1' }, { $set: { applyingUntil: new Date(Date.now() - 1000) } });
  await realApply({
    kind: 'user',
    id: userId,
    type: 'credit',
    amountPaise: 1500,
    reason: Transaction.REASONS.ADMIN_ADJUSTMENT_CREDIT,
    idempotencyKey: 'admin:manual:zpy_rec_conc_1',
    description: 'Manual reconciliation after timeout',
  });
  const closed = await paymentAdmin.markReconciled({ cfOrderId: 'zpy_rec_conc_1', adminId, notes: 'Closed after expiry' });
  expect(closed.reconciledAt).toBeTruthy();

  // Delayed worker resumes and runs the REAL walletService.apply().
  releaseWorker();
  const workerResult = await workerPromise;
  spy.mockRestore();
  expect(workerResult).toMatchObject({ ok: true, action: 'already_reconciled' });

  // Verify balance, ledger, and payment state all reflect exactly one ₹15.00 credit.
  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(1500);
  expect(wallet.closedOpKeys).toContain('topup:cf_rec_conc_1');
  expect(await walletService.reconcile({ kind: 'user', id: userId })).toMatchObject({ matched: true, balance: 1500 });

  const succeeded = await Transaction.find({ 'owner.kind': 'user', 'owner.id': userId, status: 'succeeded' }).lean();
  expect(succeeded).toHaveLength(1);
  expect(succeeded[0].idempotencyKey).toBe('admin:manual:zpy_rec_conc_1');
  expect(succeeded[0].amountPaise).toBe(1500);

  const autoTxn = await Transaction.findOne({ idempotencyKey: 'topup:cf_rec_conc_1' }).lean();
  expect(autoTxn?.status).toBe('reversed');

  const after = await PaymentIntent.findOne({ cfOrderId: 'zpy_rec_conc_1' }).lean();
  expect(after.reconciledAt).toEqual(closed.reconciledAt);
  expect(after.appliedAt).toBeUndefined();
  expect(after.applyingToken).toBeUndefined();
  expect(after.applyingUntil).toBeUndefined();
});

test('manual closure also blocks a worker paused after inserting a pending wallet ledger row', async () => {
  const userId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const intent = await PaymentIntent.create({
    cfOrderId: 'zpy_rec_mid_1',
    cfPaymentId: 'cf_rec_mid_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 1500,
    status: 'captured',
    capturedAt: new Date(Date.now() - 120000),
    applyingUntil: new Date(Date.now() - 1000),
    applyingToken: 'expired-token-1',
    reconciliationRequired: true,
  });

  // Earlier worker already inserted its pending ledger row before stalling.
  await Transaction.create({
    type: 'credit',
    owner: { kind: 'user', id: userId },
    amountPaise: 1500,
    reason: Transaction.REASONS.WALLET_TOPUP,
    refPaymentIntentId: intent._id,
    idempotencyKey: 'topup:cf_rec_mid_1',
    status: 'pending',
  });

  // Admin credits manually and closes the expired intent.
  await walletService.apply({
    kind: 'user',
    id: userId,
    type: 'credit',
    amountPaise: 1500,
    reason: Transaction.REASONS.ADMIN_ADJUSTMENT_CREDIT,
    idempotencyKey: 'admin:manual:zpy_rec_mid_1',
    description: 'Manual credit',
  });
  await paymentAdmin.markReconciled({ cfOrderId: 'zpy_rec_mid_1', adminId, notes: 'Closed after expiry' });

  // Stalled worker finishes the wallet write with the same pending idempotency key.
  await expect(walletService.apply({
    kind: 'user',
    id: userId,
    type: 'credit',
    amountPaise: 1500,
    reason: Transaction.REASONS.WALLET_TOPUP,
    idempotencyKey: 'topup:cf_rec_mid_1',
    refs: { paymentIntentId: intent._id },
    description: 'Wallet top-up',
  })).rejects.toMatchObject({ status: 409, code: 'WALLET_OP_CLOSED' });

  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(1500);
  expect(await walletService.reconcile({ kind: 'user', id: userId })).toMatchObject({ matched: true, balance: 1500 });

  const succeeded = await Transaction.find({ 'owner.kind': 'user', 'owner.id': userId, status: 'succeeded' }).lean();
  expect(succeeded).toHaveLength(1);
  expect(succeeded[0].idempotencyKey).toBe('admin:manual:zpy_rec_mid_1');
  const autoTxn = await Transaction.findOne({ idempotencyKey: 'topup:cf_rec_mid_1' }).lean();
  expect(autoTxn.status).toBe('reversed');
});

test('unified wallet reconciliation (order A): manual credit before closure blocks racing worker from double-crediting', async () => {
  const userId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  await PaymentIntent.create({
    cfOrderId: 'zpy_rec_uni_a',
    cfPaymentId: 'cf_rec_uni_a',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 1500,
    status: 'captured',
    capturedAt: new Date(Date.now() - 120000),
    reconciliationRequired: true,
  });

  // Pause the automatic worker right BEFORE its walletService.apply() call.
  let releaseWorker;
  const workerPaused = new Promise((resolve) => { releaseWorker = resolve; });
  let workerEntered;
  const workerReady = new Promise((resolve) => { workerEntered = resolve; });

  const realApply = walletService.apply;
  const spy = jest.spyOn(walletService, 'apply').mockImplementationOnce(async (args) => {
    workerEntered();
    await workerPaused;
    return realApply(args);
  });

  const workerPromise = payments.handleWebhook(webhook('zpy_rec_uni_a', 'cf_rec_uni_a', 15));
  await workerReady;

  // Also pause PaymentIntent closure right after the operator's wallet write so
  // the racing worker runs in the EXACT gap before reconciledAt is persisted.
  const origFindOneAndUpdate = PaymentIntent.findOneAndUpdate.bind(PaymentIntent);
  let releaseClose;
  const closePaused = new Promise((resolve) => { releaseClose = resolve; });
  let closeEntered;
  const closeReady = new Promise((resolve) => { closeEntered = resolve; });
  const closeSpy = jest.spyOn(PaymentIntent, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
    closeEntered();
    await closePaused;
    return origFindOneAndUpdate(...args);
  });

  const opPromise = paymentAdmin.reconcileWalletTopup({
    cfOrderId: 'zpy_rec_uni_a',
    adminId,
    notes: 'Manual credit while worker in flight',
  });
  await closeReady;

  // Worker wakes up BEFORE PaymentIntent.reconciledAt is saved!
  releaseWorker();
  const workerResult = await workerPromise;
  spy.mockRestore();
  expect(workerResult.ok).toBe(true);

  // Now operator finishes closing PaymentIntent.
  releaseClose();
  const opResult = await opPromise;
  closeSpy.mockRestore();
  expect(opResult).toMatchObject({ ok: true, action: 'reconciled_and_credited', alreadyApplied: false });

  // Repeat operator call reports existing reconciliation instead of crediting again.
  const repeat = await paymentAdmin.reconcileWalletTopup({ cfOrderId: 'zpy_rec_uni_a', adminId, notes: 'Repeat' });
  expect(repeat).toMatchObject({ ok: true, action: 'already_reconciled', alreadyApplied: true });

  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(1500);
  expect(await walletService.reconcile({ kind: 'user', id: userId })).toMatchObject({ matched: true, balance: 1500 });

  const succeeded = await Transaction.find({ 'owner.kind': 'user', 'owner.id': userId, status: 'succeeded' }).lean();
  expect(succeeded).toHaveLength(1);
  expect(succeeded[0].idempotencyKey).toBe('topup:cf_rec_uni_a');
  expect(succeeded[0].amountPaise).toBe(1500);

  const after = await PaymentIntent.findOne({ cfOrderId: 'zpy_rec_uni_a' }).lean();
  expect(after.appliedAt).toBeTruthy();
  expect(after.reconciledAt).toBeTruthy();
  expect(after.reconciliationRequired).toBe(false);
  expect(after.applyingToken).toBeUndefined();
});

test('unified wallet reconciliation (order B): worker credit before appliedAt causes operator to report already_applied', async () => {
  const userId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  await PaymentIntent.create({
    cfOrderId: 'zpy_rec_uni_b',
    cfPaymentId: 'cf_rec_uni_b',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 1500,
    status: 'captured',
    capturedAt: new Date(Date.now() - 120000),
    reconciliationRequired: true,
  });

  // Worker completes the REAL wallet credit, then pauses before setting PaymentIntent.appliedAt.
  let releaseWorker;
  const workerPaused = new Promise((resolve) => { releaseWorker = resolve; });
  let workerCredited;
  const creditedReady = new Promise((resolve) => { workerCredited = resolve; });

  const realApply = walletService.apply;
  const spy = jest.spyOn(walletService, 'apply').mockImplementationOnce(async (args) => {
    const out = await realApply(args);
    workerCredited();
    await workerPaused;
    return out;
  });

  const workerPromise = payments.handleWebhook(webhook('zpy_rec_uni_b', 'cf_rec_uni_b', 15));
  await creditedReady;

  // Operator runs BEFORE worker marks appliedAt — must NOT credit a second time.
  const opResult = await paymentAdmin.reconcileWalletTopup({
    cfOrderId: 'zpy_rec_uni_b',
    adminId,
    notes: 'Operator clicked while worker finishing',
  });
  expect(opResult).toMatchObject({ ok: true, action: 'already_applied', alreadyApplied: true });

  releaseWorker();
  const workerResult = await workerPromise;
  spy.mockRestore();
  expect(workerResult.ok).toBe(true);

  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(1500);
  expect(await walletService.reconcile({ kind: 'user', id: userId })).toMatchObject({ matched: true, balance: 1500 });

  const succeeded = await Transaction.find({ 'owner.kind': 'user', 'owner.id': userId, status: 'succeeded' }).lean();
  expect(succeeded).toHaveLength(1);
  expect(succeeded[0].idempotencyKey).toBe('topup:cf_rec_uni_b');
  expect(succeeded[0].amountPaise).toBe(1500);

  const after = await PaymentIntent.findOne({ cfOrderId: 'zpy_rec_uni_b' }).lean();
  expect(after.appliedAt).toBeTruthy();
  expect(after.reconciledAt).toBeTruthy();
  expect(after.reconciliationRequired).toBe(false);
  expect(after.applyingToken).toBeUndefined();
});

test('admin wallet/adjust with cfOrderId routes through unified payment reconciliation and enforces debit/amount checks', async () => {
  const financialCtrl = require('../src/modules/admin/controllers/financial.controller');
  const auditService = require('../src/modules/admin/audit.service');
  const auditSpy = jest.spyOn(auditService, 'fromRequest').mockResolvedValue(null);

  const userId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  await PaymentIntent.create({
    cfOrderId: 'zpy_rec_adj_1',
    cfPaymentId: 'cf_rec_adj_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 1500,
    status: 'captured',
    capturedAt: new Date(Date.now() - 120000),
    reconciliationRequired: true,
  });

  const makeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    return res;
  };

  // Debit tied to cfOrderId is refused.
  const debitRes = makeRes();
  await financialCtrl.adjustWallet(
    { body: { kind: 'user', id: String(userId), type: 'debit', amountPaise: 1500, cfOrderId: 'zpy_rec_adj_1' }, auth: { sub: String(adminId) } },
    debitRes,
    (err) => { throw err; },
  );
  expect(debitRes.statusCode).toBe(400);

  // First credit reconciles and credits once.
  const res1 = makeRes();
  await financialCtrl.adjustWallet(
    { body: { kind: 'user', id: String(userId), type: 'credit', amountPaise: 1500, description: 'Matched bank txn', cfOrderId: 'zpy_rec_adj_1' }, auth: { sub: String(adminId) } },
    res1,
    (err) => { throw err; },
  );
  expect(res1.body).toMatchObject({ newBalancePaise: 1500, alreadyApplied: false, action: 'reconciled_and_credited', idempotencyKey: 'topup:cf_rec_adj_1' });

  // Second call reports already applied with same balance.
  const res2 = makeRes();
  await financialCtrl.adjustWallet(
    { body: { kind: 'user', id: String(userId), type: 'credit', amountPaise: 1500, cfOrderId: 'zpy_rec_adj_1' }, auth: { sub: String(adminId) } },
    res2,
    (err) => { throw err; },
  );
  expect(res2.body).toMatchObject({ newBalancePaise: 1500, alreadyApplied: true, action: 'already_reconciled', idempotencyKey: 'topup:cf_rec_adj_1' });

  // Mismatched amount is refused.
  let mismatchErr = null;
  await financialCtrl.adjustWallet(
    { body: { kind: 'user', id: String(userId), type: 'credit', amountPaise: 999, cfOrderId: 'zpy_rec_adj_1' }, auth: { sub: String(adminId) } },
    makeRes(),
    (err) => { mismatchErr = err; },
  );
  expect(mismatchErr).toMatchObject({ status: 400, code: 'AMOUNT_MISMATCH' });

  expect(await walletService.reconcile({ kind: 'user', id: userId })).toMatchObject({ matched: true, balance: 1500 });
  expect(await Transaction.find({ 'owner.kind': 'user', 'owner.id': userId, status: 'succeeded' }).lean()).toHaveLength(1);
  expect(auditSpy).toHaveBeenCalledTimes(2);
  auditSpy.mockRestore();
});

test('POST /payments/:cfOrderId/reconcile-wallet handles in-flight recovery and repeat calls with one credit', async () => {
  const express = require('express');
  const request = require('supertest');
  const paymentsRouter = require('../src/modules/admin/routes/payments.routes');
  const auditService = require('../src/modules/admin/audit.service');
  const auditSpy = jest.spyOn(auditService, 'fromRequest').mockResolvedValue(null);

  const userId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  await PaymentIntent.create({
    cfOrderId: 'zpy_rec_http_1',
    cfPaymentId: 'cf_rec_http_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 1500,
    status: 'captured',
    capturedAt: new Date(Date.now() - 120000),
    reconciliationRequired: true,
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { sub: String(adminId) }; next(); });
  app.use('/api/admin', paymentsRouter);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message, code: err.code }));

  let releaseWorker;
  const workerPaused = new Promise((resolve) => { releaseWorker = resolve; });
  let workerEntered;
  const workerReady = new Promise((resolve) => { workerEntered = resolve; });

  const realApply = walletService.apply;
  const spy = jest.spyOn(walletService, 'apply').mockImplementationOnce(async (args) => {
    workerEntered();
    await workerPaused;
    return realApply(args);
  });

  const workerPromise = payments.handleWebhook(webhook('zpy_rec_http_1', 'cf_rec_http_1', 15));
  await workerReady;

  const first = await request(app)
    .post('/api/admin/payments/zpy_rec_http_1/reconcile-wallet')
    .send({ notes: 'Admin clicked Reconcile wallet top-up' });
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({
    ok: true,
    action: 'reconciled_and_credited',
    alreadyApplied: false,
    idempotencyKey: 'topup:cf_rec_http_1',
    newBalancePaise: 1500,
  });

  releaseWorker();
  const workerResult = await workerPromise;
  spy.mockRestore();
  expect(workerResult).toMatchObject({ ok: true, action: 'already_applied' });

  const repeat = await request(app)
    .post('/api/admin/payments/zpy_rec_http_1/reconcile-wallet')
    .send({ notes: 'Repeat click' });
  expect(repeat.status).toBe(200);
  expect(repeat.body).toMatchObject({
    ok: true,
    action: 'already_reconciled',
    alreadyApplied: true,
    idempotencyKey: 'topup:cf_rec_http_1',
    newBalancePaise: 1500,
  });

  expect(await walletService.reconcile({ kind: 'user', id: userId })).toMatchObject({ matched: true, balance: 1500 });
  const succeeded = await Transaction.find({ 'owner.kind': 'user', 'owner.id': userId, status: 'succeeded' }).lean();
  expect(succeeded).toHaveLength(1);
  expect(succeeded[0].idempotencyKey).toBe('topup:cf_rec_http_1');
  expect(auditSpy).toHaveBeenCalledTimes(2);
  auditSpy.mockRestore();
});

test('concurrent wallet creation race: wallet appearing between first update and follow-up read retries safely once', async () => {
  const userId = new mongoose.Types.ObjectId();
  const key = 'topup:cf_rec_create_race_1';

  const origFindOneAndUpdate = Wallet.findOneAndUpdate.bind(Wallet);
  const origFindOne = Wallet.findOne.bind(Wallet);

  // Deterministically force the exact interleaving:
  //   1. Call 1 creates Transaction(pending) and pauses before its Wallet read.
  //   2. Call 2 sees the first Wallet.findOneAndUpdate return null (no wallet yet),
  //      then pauses BEFORE its follow-up Wallet.findOne.
  //   3. Call 1 creates the Wallet doc (appliedOpKeys: []) and pauses right after.
  //   4. Call 2 resumes Wallet.findOne and sees the newly created Wallet with empty keys.
  //   5. All three concurrent calls finish and must all resolve cleanly with 1 credit.
  let walletExistsGateResolve;
  const walletExistsGate = new Promise((resolve) => { walletExistsGateResolve = resolve; });
  let firstMissSeen = false;
  let injectedWalletRead = false;

  const findUpdateSpy = jest.spyOn(Wallet, 'findOneAndUpdate').mockImplementation(async (filter, update, opts) => {
    const isTarget = String(filter?.['owner.id']) === String(userId);
    const out = await origFindOneAndUpdate(filter, update, opts);
    if (isTarget && !out && !firstMissSeen) {
      firstMissSeen = true;
    }
    return out;
  });

  const findOneSpy = jest.spyOn(Wallet, 'findOne').mockImplementation(async (filter, ...rest) => {
    const isTarget = String(filter?.['owner.id']) === String(userId);
    if (isTarget && firstMissSeen && !injectedWalletRead && filter?.['owner.kind'] === 'user') {
      injectedWalletRead = true;
      // Ensure a Wallet doc exists RIGHT before the follow-up read returns,
      // mirroring a sibling caller creating the wallet in that exact gap.
      await Wallet.create({ owner: { kind: 'user', id: userId }, balancePaise: 0 }).catch((e) => {
        if (e.code !== 11000) throw e;
      });
      walletExistsGateResolve();
      await walletExistsGate;
    }
    return origFindOne(filter, ...rest);
  });

  const call = () => walletService.apply({
    kind: 'user',
    id: userId,
    type: 'credit',
    amountPaise: 15000,
    reason: Transaction.REASONS.WALLET_TOPUP,
    idempotencyKey: key,
    description: 'Concurrent creation race test',
  });

  const results = await Promise.all([call(), call(), call()]);
  findUpdateSpy.mockRestore();
  findOneSpy.mockRestore();

  // Every concurrent caller succeeds or reports the already-applied result.
  expect(injectedWalletRead).toBe(true);
  expect(results).toHaveLength(3);
  expect(results.filter((r) => r.deduped === false)).toHaveLength(1);
  expect(results.filter((r) => r.deduped === true)).toHaveLength(2);

  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(15000);
  expect(wallet.version).toBe(1);
  expect(await walletService.reconcile({ kind: 'user', id: userId })).toMatchObject({ matched: true, balance: 15000 });

  const txns = await Transaction.find({ idempotencyKey: key }).lean();
  expect(txns).toHaveLength(1);
  expect(txns[0].status).toBe('succeeded');
  expect(txns[0].balanceAfterPaise).toBe(15000);
});
