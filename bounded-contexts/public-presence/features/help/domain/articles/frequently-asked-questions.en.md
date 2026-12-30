---
slug: frequently-asked-questions
title: Frequently asked questions
description: Short answers about marketplace availability, seller fees, shipping, payouts, and order protection.
audience: buyer
category: getting-started
reviewedAt: "2026-12-25"
citedPolicies: ["commercial-terms.checkout-processing-fee", "settlement.clearance-window"]
relatedFlows: []
claimCategories: ["protection", "fees", "payouts", "shipping"]
promiseTable:
  - claim: Marketplace checkout is not open during prelaunch.
    issues: ["#4352"]
    tests: ["bounded-contexts/auth/support/api-support/register-routes.test.ts", "scripts/digitalocean-platform-config.test.mjs"]
  - claim: "Access is by invitation: the waitlist feeds numbered beta invite waves, with no promised dates and no guaranteed invitation."
    issues: ["#8371", "#12783"]
    tests: ["bounded-contexts/public-presence/features/waitlist/domain/wave-policy.test.ts", "bounded-contexts/auth/support/api-support/register-routes.test.ts"]
  - claim: Published fees, checkout, and shipping promises reflect tested marketplace behavior.
    issues: ["#4352"]
    tests: ["bounded-contexts/public-presence/features/help/api/public-policy-values.test.ts", "bounded-contexts/payments/features/payments/api/runtime.test.ts", "bounded-contexts/fulfillment/features/shipments/api/runtime.test.ts"]
  - claim: Seller funds release after recorded delivery plus the published clearance window.
    issues: ["#4287"]
    tests: ["bounded-contexts/settlement/features/wallets/read-model/queries.db.test.ts"]
---
## Is Chase Sets live yet?

Not yet. Trading isn't open yet. When it opens, it starts by invitation. You can join the waitlist to request early access, and invitations go out in numbered beta waves. Joining the waitlist does not guarantee an invitation, and no launch or wave dates are promised.

## Where can sellers review fees?

The current [marketplace sales fee schedule](/sales-fees) explains the standard seller fee, per-item cap, and listing-time fee locks. The Founders offer is a draft under review and is not a current discount; the [draft terms](/founders) describe what is proposed. Buyers pay a checkout processing fee, shown before payment: {{policy:checkout-processing-fee.card.bps}} plus {{policy:checkout-processing-fee.card.fixed}} by card, {{policy:checkout-processing-fee.bank-account.bps}} plus {{policy:checkout-processing-fee.bank-account.fixed}} by bank account, and {{policy:checkout-processing-fee.platform-credit.bps}} plus {{policy:checkout-processing-fee.platform-credit.fixed}} with Chase Sets credit. The total can also include shipping, sales tax, and any optional authenticity check the buyer adds.

## How does shipping work?

Checkout shows the shipping method, estimate, items from the same seller, and any earned shipping allowance before payment. Sellers buy USPS labels in-product. Parcels get tracking automatically; low-value cards sent as letter mail have no tracking. [Shipping requirements](/help/selling/shipping-requirements) covers evidence tiers, signature and insurance thresholds, and address handling.

## When do sellers get paid?

Sale proceeds stay pending until the order is delivered, then clear {{policy:settlement.clearance.base.days}} after delivery on the standard window or {{policy:settlement.clearance.extended.days}} on the extended window. [Getting paid](/help/selling/getting-paid) explains the windows, what pauses funds, and how payouts work.

## How are purchases protected?

Every order includes [Order protection](/help/buying/order-protection) — there is never a separate buyer protection fee. Order problems open structured support cases with stamped deadlines and automatic default remedies; [Refunds and returns](/help/buying/refunds-and-returns) covers cancellations, problem reports, and how return refunds release.
