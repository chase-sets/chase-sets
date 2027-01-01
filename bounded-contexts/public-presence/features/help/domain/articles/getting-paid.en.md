---
slug: getting-paid
title: Getting paid
description: When sale proceeds become available, what the clearance window depends on, what pauses funds, and how payouts work.
audience: seller
category: selling
reviewedAt: "2026-12-25"
citedPolicies: ["settlement.clearance-window", "settlement.payout-bounds", "platform-operations.platform-remedies"]
relatedFlows: ["refund-status"]
claimCategories: ["payouts", "protection"]
promiseTable:
  - claim: Sale proceeds and shipping payouts stay pending until delivery is recorded and the clearance window has passed; the one exception is an order refunded in full at the seller's cost, whose own pending proceeds are released to cover the refund.
    issues: ["#4287"]
    tests: ["bounded-contexts/settlement/features/wallets/read-model/queries.db.test.ts", "bounded-contexts/settlement/features/wallets/integrations/fulfillment-source/fulfillment-source-projection.test.ts"]
  - claim: Open support requests, fraud reviews, and chargebacks hold seller funds, and a chargeback hold releases when the dispute is won or when Chase Sets releases it after review.
    issues: ["#4491", "#4499"]
    tests: ["bounded-contexts/settlement/features/wallets/integrations/support-source/support-source-projection.test.ts", "bounded-contexts/settlement/features/wallets/integrations/payment-source/payment-source-projection.test.ts"]
  - claim: Payout requests are validated against the published bounds, the available balance, support holds, negative balances, and payout setup, with failed payouts returned to the wallet.
    issues: ["#4287", "#4570"]
    tests: ["bounded-contexts/settlement/features/payouts/api/runtime.test.ts", "bounded-contexts/settlement/features/payouts/domain/payout-policy.test.ts"]
  - claim: New sale proceeds offset a negative balance before entering the clearance pipeline.
    issues: ["#4534"]
    tests: ["bounded-contexts/settlement/features/wallets/integrations/payment-source/payment-source-projection.test.ts", "bounded-contexts/settlement/features/wallets/domain/domain.test.ts"]
  - claim: Platform-covered resolution copy separates the seller allocation from platform coverage and does not treat coverage as a fault finding.
    issues: ["#5222"]
    tests: ["bounded-contexts/platform-operations/features/support-requests/domain/customer-remedy-status.test.ts"]
---
## Pending, then available

When a buyer's payment is captured, your money posts to your Chase Sets wallet as pending: one entry for the item proceeds and, when the order carries one, a separate entry for your shipping payout. Pending funds become available automatically once the order is delivered and the clearance window has passed. Both entries release on the same schedule.

Delivery is the gate. Release normally requires a recorded delivery for the order, and that is what starts the clock. For a tracked parcel, carrier tracking records the delivery — see [Shipping requirements](/help/selling/shipping-requirements). A letter has no tracking, so you mark its shipment delivered yourself. Do that only once it has arrived, never because it was mailed or time has passed. It is your own confirmation, not tracking proof. If the buyer says it never arrived, the steps in [Order protection](/help/buying/order-protection) apply. An order with no recorded delivery does not release, no matter how much time passes.

The one exception is an order refunded in full at your cost. The refund comes out of your wallet, and that order's own pending proceeds are released to cover it, without waiting for delivery, the clearance window, or a hold.

If only part of an order is refunded at your cost while its money is still pending, the refund comes out of that pending money first. Your available balance covers only what the order's pending money does not. The rest of the order's money still becomes available on the normal schedule.

## The clearance window

Two windows exist today: a standard window of {{policy:settlement.clearance.base.days}} after delivery and an extended window of {{policy:settlement.clearance.extended.days}} after delivery.

The standard window applies when everything about the sale checks out: the platform has marked your account a trusted seller, your payouts are not under manual review, your account has at least one eligible review, no risk signals are linked to your account, the buyer paid at least part of the order through the payment processor and a sales fee applied, and the sale is under {{policy:settlement.clearance.high-value-threshold}}. If any of those conditions is not met — including every sale at or above {{policy:settlement.clearance.high-value-threshold}}, and all sales while your account is new — the extended window applies instead.

These are the current published values; this page reads them live from the platform policy.

## What pauses funds

Some events hold your funds beyond the normal schedule:

- An open support request on an order holds that order's funds until the request is resolved, and refund-shaped resolutions keep the hold for the refund.
- A payment fraud review holds funds until the payment is approved. An early fraud warning also holds funds, and Chase Sets normally tries to refund the payment. If the buyer's bank disputes it instead, the hold ends when the dispute is won. Chase Sets can also release the hold after review.
- A chargeback holds the disputed order's funds and releases them if the dispute is won. After a lost dispute, the funds stay held unless Chase Sets releases them after review. When a chargeback arrives after funds were released, the disputed amount is recovered from your balance.

Held amounts are excluded from what you can pay out, and orders under an active hold do not mature, except to cover their own full refund as described above.

## Platform-covered resolutions

When Chase Sets approves platform coverage for all or part of a support resolution, the support case shows your allocation separately from the amount Chase Sets is covering. A fully platform-covered resolution shows a seller allocation of $0.00; a split resolution shows both amounts in the same currency. Coverage does not by itself establish seller fault.

An approved remedy alone is not a hold-release confirmation. If the displayed allocation looks wrong or a hold remains after the support case completes, use the escalation path in the support case or contact support@chasesets.com.

## Requesting a payout

Payouts are seller-initiated. You request a payout of your available balance to the bank account connected during payout setup; the current bounds are {{policy:settlement.payout.minimum}} minimum and {{policy:settlement.payout.maximum}} maximum per request. A payout moves through requested, on the way, and paid; if the provider fails the payout, the amount returns to your wallet.

A payout request is refused when:

- payout setup is incomplete, its status could not be refreshed, or the payment provider still needs something from you
- any of your available funds come from an order that is under a hold
- your balance is negative
- the amount is more than you have available, or part of your balance is set aside for a checkout in progress
- the amount is not more than the payout fee
- one of your payouts failed in the last seven days, or an earlier request has waited more than 15 minutes for confirmation
- the Chase Sets balance with the payment provider is too low to cover it

For 24 hours after you change your payout destination, you can't request a payout.

## Shipping allowance and Order Protection

Every sale carries a seller-funded fulfillment allowance. The allowance funds the order's Order Protection contribution first and shipping second, and your order payout detail itemizes both. See [Marketplace sales and checkout fees](/sales-fees) for the published rates.

## Money you add yourself

Where Add funds is available, choose an amount in Money. Check the fee and total for each available payment method before continuing. A US bank payment can take up to four business days to clear, even when Stripe verifies your account right away. It counts toward your limits while you wait. Check Money instead of paying again. A new account may have to wait longer after the payment clears; the page shows the wait.

This money pays for purchases and shipping labels, not payouts. Withdraw added money asks for the unspent amount back on the original card or bank account. For a bank payment, ask within 180 days. The processing fee is not refunded. Contact support if you can no longer request a refund. If your bank returns a payment after you spent it, your balance can go below zero.

## If your balance goes negative

Refunds, chargebacks, and payout recoveries can push a wallet below zero. New sale proceeds then offset the negative balance first, before any remainder enters the normal clearance pipeline. Payout requests stay paused until the balance recovers, and a large negative balance that lasts moves the account to collections, which also makes your listings unavailable to buyers. Listings do not come back by themselves when the balance recovers, so choose **End time away** on [your listings](/account/listings).
