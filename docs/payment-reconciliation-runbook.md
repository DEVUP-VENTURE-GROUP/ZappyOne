# Payment Reconciliation & Staging Rollout Runbook

Applies to branch `fix/main-review-payment-location-availability`.

## Operator rule: never use generic Manual Credit / Debit for top-up recovery

- **Wallet top-up payments:** Always open **Money → Payments → Needs action** and click **Reconcile wallet top-up** on the captured row. That calls `POST /api/admin/payments/:cfOrderId/reconcile-wallet`, claims the shared durable key `topup:<cfPaymentId>`, credits at most once, and closes the reconciliation record.
- **Generic Wallet Operations (`Manual Credit / Debit`):** Reserved strictly for unrelated adjustments (bonuses, penalties, manual corrections). Do not pair it with **Mark fixed** / **Close without credit** to recover a captured top-up payment.
- **Close without credit:** Use only if the payment was definitively resolved outside the wallet (for example, refunded externally).

## 1. Pre-rollout legacy pending wallet audit (read-only)

Before enabling automatic recovery in staging or production, run from `server/`:

```bash
node scripts/audit-pending-wallets.js
```

- Exits `0` when there are no `status: 'pending'` transactions and every wallet matches `SUM(succeeded)`.
- Exits `2` and prints JSON classifications otherwise:
  - `IN_APPLIED_KEYS`: Balance already updated; safe to allow normal recovery to flip `pending` → `succeeded`.
  - `IN_CLOSED_KEYS`: Manually closed; do not re-credit.
  - `LEGACY_PRE_APPLIED_OP_KEYS` / `RING_FULL_AMBIGUOUS`: Reconcile manually against gateway and ledger history before enabling automatic retry on that row.
  - `OPEN_PENDING_NEEDS_REVIEW` / `NO_WALLET_YET`: Check gateway status and owner balance before resolving.

## 2. Staging smoke test (signed-in Admin UI)

1. Ensure `admin/` is built (`npm run build`) and pointed at the staging API, with a captured test `wallet_topup` payment flagged `reconciliationRequired: true` (`reconciledAt` unset).
2. Open **Money → Payments → Needs action**.
3. Click **Reconcile wallet top-up** on the test row, enter an audit note, and submit.
   - Expected: toast shows **"Wallet top-up credited and reconciled — new balance: ₹…"**.
   - Check wallet balance increased **once** and exactly **1** `status: 'succeeded'` transaction exists with `idempotencyKey = topup:<cfPaymentId>`.
4. Repeat the action via API (`POST /api/admin/payments/:cfOrderId/reconcile-wallet`) on the same test order ID.
   - Expected: `200`, `{ ok: true, action: 'already_reconciled', alreadyApplied: true }`, balance unchanged.
5. Open **System → Audit Log** and verify `admin.payment_reconciled_wallet` entries exist for both calls with the operator ID, `cfOrderId`, `idempotencyKey`, `alreadyApplied`, and `notes`.
6. Confirm a test row resolved through **Close without credit** does not credit on subsequent webhook or sweep attempts.

## 3. Non-wallet payment purposes check (staging)

Verify one test capture + duplicate webhook replay for each non-wallet purpose before expanding online payments:
- `order_payment` (Rakshak order marked `paid` once)
- `booking_payment` / `repair_payment` across `repair`, `pet`, and `helping` (including `itemsPaise` replay safety via `itemMoney.paymentIds`)
- `event_advance_payment` and `event_remaining_payment`
- `dues_payment` (worker and shop)
- `subscription`
