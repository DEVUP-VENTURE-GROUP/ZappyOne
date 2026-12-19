// Verifies capture and domain application are tracked separately, unapplied
// captures are retried by the recovery sweep, and wallet/order/helping updates
// apply exactly once even when interrupted mid-flight or replayed.
const mongoose = require('mongoose');
const { startMongo, stopMongo } = require('./helpers');
const PaymentIntent = require('../src/modules/payment/payment-intent.model');
const Order = require('../src/modules/order/order.model');
const Wallet = require('../src/modules/wallet/wallet.model');
const Transaction = require('../src/modules/payment/transaction.model');
const walletService = require('../src/modules/wallet/wallet.service');
const payments = require('../src/modules/payment/payment.service');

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

test('wallet top-up: crash after capture leaves appliedAt unset, sweep retries and credits exactly once', async () => {
  const userId = new mongoose.Types.ObjectId();
  await PaymentIntent.create({
    cfOrderId: 'zpy_rec_wallet_1',
    owner: { kind: 'user', id: userId },
    purpose: 'wallet_topup',
    amountPaise: 25000,
    status: 'created',
  });

  // First attempt fails after capture (simulates transient DB/network crash).
  const applySpy = jest.spyOn(walletService, 'apply').mockRejectedValueOnce(new Error('transient_wallet_failure'));
  await expect(payments.handleWebhook(webhook('zpy_rec_wallet_1', 'cf_rec_1', 250))).rejects.toThrow('transient_wallet_failure');
  applySpy.mockRestore();

  const afterFail = await PaymentIntent.findOne({ cfOrderId: 'zpy_rec_wallet_1' }).lean();
  expect(afterFail.status).toBe('captured');
  expect(afterFail.capturedAt).toBeTruthy();
  expect(afterFail.appliedAt).toBeUndefined();
  expect(afterFail.applyingUntil).toBeUndefined();
  expect(afterFail.reconciliationRequired).toBe(true);

  // Recovery sweep retries the unapplied capture without needing a gateway call.
  const sweep = await payments.reconcilePendingIntents();
  expect(sweep.retried).toBeGreaterThanOrEqual(1);

  const afterSweep = await PaymentIntent.findOne({ cfOrderId: 'zpy_rec_wallet_1' }).lean();
  expect(afterSweep.status).toBe('captured');
  expect(afterSweep.appliedAt).toBeTruthy();
  expect(afterSweep.reconciliationRequired).toBe(false);

  // Replay webhook after completion does nothing extra.
  const replay = await payments.handleWebhook(webhook('zpy_rec_wallet_1', 'cf_rec_1', 250));
  expect(replay).toMatchObject({ ok: true, action: 'already_applied_or_unknown' });

  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(25000);
  const txns = await Transaction.find({ idempotencyKey: 'topup:cf_rec_1' }).lean();
  expect(txns).toHaveLength(1);
});

test('wallet top-up: if wallet already credited before process died, retry marks appliedAt without double-crediting', async () => {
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

  // Simulate credit already landed before crash prior to setting appliedAt.
  await walletService.apply({
    kind: 'user',
    id: userId,
    type: 'credit',
    amountPaise: 15000,
    reason: Transaction.REASONS.WALLET_TOPUP,
    idempotencyKey: 'topup:cf_rec_2',
    refs: { paymentIntentId: intent._id },
    description: 'Wallet top-up',
  });

  const sweep = await payments.reconcilePendingIntents();
  expect(sweep.retried).toBeGreaterThanOrEqual(1);

  const after = await PaymentIntent.findById(intent._id).lean();
  expect(after.appliedAt).toBeTruthy();

  const wallet = await Wallet.findOne({ 'owner.kind': 'user', 'owner.id': userId }).lean();
  expect(wallet.balancePaise).toBe(15000);
  const txns = await Transaction.find({ idempotencyKey: 'topup:cf_rec_2' }).lean();
  expect(txns).toHaveLength(1);
});

test('order payment: unapplied capture is retried and marks order paid once', async () => {
  const userId = new mongoose.Types.ObjectId();
  const order = await Order.create({
    userId,
    service: 'screen_replacement',
    pickupLocation: { address: '123 Main Rd', coordinates: [78.38, 17.44] },
    pricing: { basePrice: 500, total: 500 },
    payment: { method: 'upi', status: 'pending' },
  });
  await PaymentIntent.create({
    cfOrderId: 'zpy_rec_ord_1',
    cfPaymentId: 'cf_rec_ord_1',
    owner: { kind: 'user', id: userId },
    purpose: 'order_payment',
    orderId: order._id,
    amountPaise: 50000,
    status: 'captured',
    capturedAt: new Date(Date.now() - 120000),
  });

  const sweep = await payments.reconcilePendingIntents();
  expect(sweep.retried).toBeGreaterThanOrEqual(1);

  const updated = await Order.findById(order._id).lean();
  expect(updated.payment.status).toBe('paid');
  expect(updated.payment.transactionId).toBe('cf_rec_ord_1');
  const intent = await PaymentIntent.findOne({ cfOrderId: 'zpy_rec_ord_1' }).lean();
  expect(intent.appliedAt).toBeTruthy();
});
