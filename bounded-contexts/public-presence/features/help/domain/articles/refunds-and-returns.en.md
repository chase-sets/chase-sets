---
slug: refunds-and-returns
title: Refunds and returns
description: How cancellations, order problems, returns, and refunds work — what each side provides and what happens on the deadlines.
audience: buyer
category: buying
reviewedAt: "2026-12-31"
citedPolicies: ["platform-operations.support-deadlines", "platform-operations.platform-remedies"]
relatedFlows: ["return-request", "buyer-cancel-request", "product-not-received", "product-damaged", "wrong-product-received", "missing-products", "refund-status"]
claimCategories: ["protection", "shipping"]
promiseTable:
  - claim: Refunds are issued only through order cancellation, support-flow resolutions, or platform fraud safeguards, first to the card or bank account charged and then to the wallet balance used on the order, and capped at the remaining refundable amount.
    issues: ["#3560"]
    tests: ["bounded-contexts/payments/features/payments/domain/domain.test.ts", "bounded-contexts/payments/features/payments/domain/balance-credit-refund.test.ts", "bounded-contexts/payments/features/refunds/api/runtime.test.ts"]
  - claim: A buyer can cancel self-service until packing starts, and a captured payment is refunded including the order's checkout-fee share even when capture lands after cancellation.
    issues: ["#3557"]
    tests: ["bounded-contexts/ordering/features/orders/api/runtime-order-lifecycle.test.ts", "bounded-contexts/payments/features/refunds/integrations/ordering/order-cancellation-refund-effect-projection.test.ts"]
  - claim: A seller can cancel a paid sale self-service until packing starts; the buyer receives a full refund and the cancellation is recorded in the seller cancellation rate.
    issues: ["#6453"]
    tests: ["bounded-contexts/ordering/features/orders/api/cancel-sale.db.test.ts", "bounded-contexts/payments/features/refunds/integrations/ordering/order-cancellation-refund-effect-projection.test.ts"]
  - claim: Order problems run through structured support flows with evidence checklists, stamped response deadlines, and default remedies applied on seller silence.
    issues: ["#3722", "#4288"]
    tests: ["bounded-contexts/platform-operations/features/support-requests/domain/domain.test.ts", "bounded-contexts/platform-operations/features/support-requests/api/runtime.test.ts"]
  - claim: A full refund for a whole order gives back its items, shipping, sales tax, and checkout-fee share, and a full refund for some items gives back those items and their sales tax.
    issues: ["#14574"]
    tests: ["bounded-contexts/platform-operations/features/support-requests/domain/order-refund.test.ts", "bounded-contexts/platform-operations/features/support-requests/api/order-refund.db.test.ts"]
  - claim: Return refunds require completed return evidence, are gated on return delivery, and release after the inspection window unless the seller disputes condition; high-value returns require support review.
    issues: ["#4248"]
    tests: ["bounded-contexts/platform-operations/features/support-requests/domain/domain.test.ts", "bounded-contexts/payments/features/refunds/integrations/support/support-refund-effect-projection.test.ts"]
  - claim: When support decides against a refund for an item that came back, the refund isn't sent and the item is still the buyer's.
    issues: ["#14989"]
    tests: ["bounded-contexts/platform-operations/features/support-requests/domain/return-decision.test.ts", "bounded-contexts/payments/tests/refund-effect-durability.db.test.ts"]
  - claim: Platform-covered remedies present the approved refund, return obligation, funding allocation, and next action in neutral customer language.
    issues: ["#5222"]
    tests: ["bounded-contexts/platform-operations/features/support-requests/domain/customer-remedy-status.test.ts"]
---
## Current availability

Marketplace checkout opens at launch. Until then, the public site does not create purchases, charges, refunds, or returns.

## Where refunds come from

There is no ad-hoc refund button on either side. A refund is created by one of three things: an order cancellation, the resolution of a support request, or a platform fraud safeguard. A refund goes first to the card or bank account you paid with, up to what was charged there. If you also used wallet balance on the order, the rest goes back to that balance. No combination of refunds can exceed what was actually paid.

## Cancelling an order

Before payment completes, a buyer or seller can cancel and nothing is charged. After payment, either account can still cancel self-service until packing starts. A buyer cancellation refunds the order total plus the order's share of the checkout fee, and this holds even if the payment capture lands after the cancellation. A seller cancellation gives the buyer a full refund and is recorded in the seller cancellation rate. Once packing has started, cancellation becomes a support request the seller confirms — and if the seller does not respond within {{policy:support-deadlines.buyer-cancel-request.seller-response.hours}}, the cancellation is confirmed automatically.

A seller who cannot fulfill an order after packing starts raises it as an urgent support case whose default outcome is a full refund to the buyer.

## Reporting a problem with an order

Order problems are structured flows opened from the order: product not received, product not as described, product arrived damaged, wrong product received, missing products, and authenticity concern. Each flow captures specific evidence up front — photos and condition notes for condition issues, item and package photos for damage, the missing quantity or a photo for shortages — and gives the seller a set of structured responses such as accepting a return, offering a partial refund or replacement, or challenging with evidence.

The seller's response deadline is stamped when the case opens; for most flows it is {{policy:support-deadlines.product-not-received.seller-response.hours}}. If the seller does not respond in time, the flow's default remedy applies automatically: a full refund when delivery cannot be proven, a return for refund for condition issues, a replacement for a wrong product. Contested cases and cases needing a calculated amount go to support review instead, with its own stamped deadline of {{policy:support-deadlines.product-not-received.support-review.hours}} for most flows. Authenticity concerns go straight to support review as urgent cases.

A full refund for a whole order gives back everything you paid for it: the items, shipping, sales tax, and the order's share of the checkout fee. If the problem is with only some of the items, a full refund gives back those items and their sales tax.

## Returns

A return starts as a return request on the order. The buyer selects a reason and provides photos of the item as received plus condition notes before any refund can be resolved. If the seller accepts — or does not respond within {{policy:support-deadlines.return-request.seller-response.hours}} while the evidence checklist is complete — the case resolves as a return for refund.

The refund itself is gated on the return: it is held until return delivery is confirmed, then a five-day inspection window runs. If the seller says nothing, the refund releases automatically; if the seller disputes the returned item's condition within the window, the case converts to a support investigation and only support can release the refund. Returns on orders of $250 or more always require support review before the refund releases.

If support decides against a refund after the item came back, the item is still the buyer's, and the seller must offer to send it back. The buyer pays that postage, unless the refund was refused because of a mistake by Chase Sets or the seller. If the seller won't send the item back, support looks at the refund again.

## What refunds do on the seller side

The support case shows how the refund is allocated. A seller-funded resolution assigns the refund to the seller, a fully platform-covered resolution shows a $0.00 seller allocation, and a split resolution shows the seller and Chase Sets amounts in the same currency. Platform coverage does not by itself establish seller fault. An approved allocation describes the resolution; the case remains in progress until the required refund and settlement effects are reconciled.

Open cases can hold the order's funds — see [Getting paid](/help/selling/getting-paid) for how holds interact with payouts.

## Support

For questions about a refund in progress, open a refund-status request from the order or contact support@chasesets.com.
