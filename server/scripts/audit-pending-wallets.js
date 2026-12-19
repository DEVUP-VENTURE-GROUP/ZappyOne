/**
 * Read-only audit for legacy `status: 'pending'` wallet transactions and
 * denormalized wallet balance mismatches before enabling automatic payment
 * recovery in staging or production.
 *
 * Never mutates documents. Exits 0 when clean, 2 when rows need review.
 *
 * Run from server/:
 *   node scripts/audit-pending-wallets.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectMongo } = require('../src/config/mongo');
const Transaction = require('../src/modules/payment/transaction.model');
const Wallet = require('../src/modules/wallet/wallet.model');

const APPLIED_KEY_RING_SIZE = 500;

async function audit() {
  await connectMongo();

  const pending = await Transaction.find({ status: 'pending' })
    .select('_id owner type amountPaise reason idempotencyKey refPaymentIntentId createdAt')
    .sort({ createdAt: 1 })
    .lean();

  const findings = [];
  for (const txn of pending) {
    if (!txn.owner?.id || txn.owner.kind === 'platform') {
      findings.push({ kind: 'PENDING_TXN', classification: 'PLATFORM_OR_NO_OWNER', txn });
      continue;
    }
    const w = await Wallet.findOne({ 'owner.kind': txn.owner.kind, 'owner.id': txn.owner.id })
      .select('balancePaise appliedOpKeys closedOpKeys version')
      .lean();
    let classification = 'OPEN_PENDING_NEEDS_REVIEW';
    if (!w) classification = 'NO_WALLET_YET';
    else if (txn.idempotencyKey && w.closedOpKeys?.includes(txn.idempotencyKey)) classification = 'IN_CLOSED_KEYS';
    else if (txn.idempotencyKey && w.appliedOpKeys?.includes(txn.idempotencyKey)) classification = 'IN_APPLIED_KEYS';
    else if ((w.appliedOpKeys?.length || 0) >= APPLIED_KEY_RING_SIZE) classification = 'RING_FULL_AMBIGUOUS';
    else if (w.version > 0 && !(w.appliedOpKeys?.length)) classification = 'LEGACY_PRE_APPLIED_OP_KEYS';
    findings.push({
      kind: 'PENDING_TXN',
      classification,
      txnId: String(txn._id),
      owner: `${txn.owner.kind}:${txn.owner.id}`,
      amountPaise: txn.amountPaise,
      reason: txn.reason,
      idempotencyKey: txn.idempotencyKey || null,
      paymentIntentId: txn.refPaymentIntentId ? String(txn.refPaymentIntentId) : null,
      createdAt: txn.createdAt,
      walletBalancePaise: w ? w.balancePaise : null,
    });
  }

  const ledgerAgg = await Transaction.aggregate([
    { $match: { status: 'succeeded', 'owner.kind': { $in: ['user', 'worker'] }, 'owner.id': { $ne: null } } },
    { $group: { _id: { kind: '$owner.kind', id: '$owner.id' }, sumPaise: { $sum: '$amountPaise' } } },
  ]);
  const expectedByOwner = new Map(ledgerAgg.map((r) => [`${r._id.kind}:${r._id.id}`, r.sumPaise]));
  const wallets = await Wallet.find({ 'owner.kind': { $in: ['user', 'worker'] } })
    .select('owner balancePaise version')
    .lean();

  const mismatches = [];
  for (const w of wallets) {
    const key = `${w.owner.kind}:${w.owner.id}`;
    const expected = expectedByOwner.get(key) || 0;
    if (w.balancePaise !== expected) {
      mismatches.push({
        owner: key,
        walletBalancePaise: w.balancePaise,
        succeededLedgerPaise: expected,
        diffPaise: w.balancePaise - expected,
      });
    }
  }

  const summary = {
    pendingCount: findings.length,
    byClassification: findings.reduce((acc, f) => ({ ...acc, [f.classification]: (acc[f.classification] || 0) + 1 }), {}),
    walletMismatchCount: mismatches.length,
  };

  console.log(JSON.stringify({ summary, findings, mismatches }, null, 2));
  await mongoose.disconnect();
  process.exit(findings.length || mismatches.length ? 2 : 0);
}

audit().catch(async (err) => {
  console.error('audit-pending-wallets failed:', err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
