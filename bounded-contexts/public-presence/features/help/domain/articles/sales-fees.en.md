---
slug: sales-fees
path: /sales-fees
title: Marketplace sales, payout, and checkout fees
description: See the live standard sales-fee, payout-fee, and checkout-fee schedules, listing-time fee locks, and the draft Founders offer.
audience: seller
category: selling
reviewedAt: "2026-12-25"
citedPolicies: ["commercial-terms.marketplace-sales-fee-schedule", "commercial-terms.checkout-processing-fee", "settlement.payout-fee"]
relatedFlows: ["listing-confirmation", "checkout-price-breakdown"]
claimCategories: ["fees"]
promiseTable:
  - claim: Published fee figures resolve from the current ratified policy documents.
    issues: ["#4353"]
    tests: ["bounded-contexts/public-presence/features/help/api/public-policy-values.test.ts", "bounded-contexts/public-presence/features/help/domain/resolve-article-policy-values.test.ts"]
  - claim: Published payout-fee figures resolve from the current Settlement payout-fee policy document.
    issues: ["#7819"]
    tests: ["bounded-contexts/public-presence/features/help/api/public-policy-values.test.ts", "deployables/platform-api/__tests__/bootstrap-production-reconciliation.db.test.ts"]
  - claim: Confirming a listing locks the resolved fee terms for its units, and later schedule revisions never change locked units.
    issues: ["#4067"]
    tests: ["bounded-contexts/marketplace/features/listings/domain/domain.test.ts", "bounded-contexts/commercial-terms/features/resolutions/read-model/resolve.test.ts"]
  - claim: The per-item fee cap is re-audited when settlement credits the seller.
    issues: ["#4099"]
    tests: ["bounded-contexts/settlement/features/wallets/integrations/payment-source/payment-source-projection.test.ts"]
  - claim: "The Founders offer is a draft awaiting counsel review and is not presented as in effect. The draft proposes a 60-day 0% marketplace sales fee window from the start of beta access and a 500 cap on numbered founder badges."
    issues: ["#4068", "#12783"]
    tests: ["bounded-contexts/public-presence/features/policies/domain/founders-offer-terms.test.ts", "bounded-contexts/identity/features/founders-cohort/domain/domain.test.ts", "bounded-contexts/commercial-terms/features/agreements/integrations/identity/founders-window-reaction.test.ts"]
  - claim: Beta access uses three numbered invite waves with ratified capacities and explicit wave-one qualification.
    issues: ["#3955"]
    tests: ["bounded-contexts/public-presence/features/waitlist/domain/wave-policy.test.ts"]
---
## One standard sales fee

Personal, business, and enterprise accounts all use the same standard schedule: {{policy:marketplace-sales-fee.standard.bps}} of the item price plus {{policy:marketplace-sales-fee.standard.fixed}}, capped at {{policy:marketplace-sales-fee.standard.cap}} per item. The fee is worked out for each item and rounded up to the next cent.

There is no separate listing fee. You see the applicable sales fee before confirming a listing, and the locked amount does not change for that transaction if the published schedule is revised later.

## How fee locks work

Confirming a listing locks the fee terms you saw — the rate, the fixed amount, and the per-item cap — for every unit created at that moment. If the published schedule changes between your fee preview and your confirmation, the confirmation is rejected and you re-confirm at the current terms; nothing is locked silently.

The lock covers the formula, not a frozen dollar figure: if you edit the item price later, the fee is recomputed from your locked terms, never from a newer schedule. Units you add when restocking lock at the schedule in effect at that time, so one listing can carry tranches at different locked terms. The same locked formula is re-applied when the order is placed, and settlement re-audits the fee — including the per-item cap — before crediting your sale proceeds.

## Founders offer (draft)

The Founders offer is a draft under review. It is not in effect, and nothing on this page promises a discount, a badge, or an invitation.

The [draft terms](/founders) describe what is proposed: a 60-day window with a 0% marketplace sales fee that would start with an account's beta access, and up to 500 numbered founder badges claimed by an account's first listing or submitted offer. The standard schedule above is the published schedule, and you always see the fee that applies before you confirm a listing.

## Beta invite waves

Access is by invitation. Join the waitlist to request early access. Beta access is admitted in three numbered waves, and joining the waitlist does not guarantee an invitation. No launch or wave dates are promised:

- Wave 1: 100 invites
- Wave 2: 250 invites
- Wave 3: 500 invites

A qualified seller signup says the person plans to sell, names at least one supported game, and selects an inventory-size range. Wave 1 requires at least 500 total signups, 50 qualified sellers, and at least five qualified sellers for each of the five supported games. It takes those qualified sellers first, then other signups who plan to both buy and sell, and then the rest of the referral queue.

Wave 2 takes qualified sellers who gave a store link first, then other qualified sellers, and then the referral queue. Wave 3 continues from the referral queue. Later waves open only while checkout failures stay below 2%, projections remain near real time, and support load stays within a solo operator's capacity.

## Checkout processing fees

Buyers see the applicable checkout fee before payment. The current processing rates are:

- Card: {{policy:checkout-processing-fee.card.bps}} plus {{policy:checkout-processing-fee.card.fixed}}
- Bank account: {{policy:checkout-processing-fee.bank-account.bps}} plus {{policy:checkout-processing-fee.bank-account.fixed}}
- Chase Sets credit: {{policy:checkout-processing-fee.platform-credit.bps}} plus {{policy:checkout-processing-fee.platform-credit.fixed}}

## Payout fees

The published payout-fee policy's standard components are {{policy:settlement.payout-fee.bps}} of the requested amount plus {{policy:settlement.payout-fee.fixed}}. Its separately configurable fixed component for the first payout of a calendar month is {{policy:settlement.payout-fee.monthly}}.

## Order Protection and shipping

Every order includes Order Protection. Each order contributes 1% of the item subtotal to the protection reserve, rounded up to the nearest cent. The seller-funded shipping allowance funds Order Protection first and shipping second; any remaining combined overflow appears to the buyer only as one Shipping amount. There is never a separate buyer-facing protection fee.

The draft Founders offer concerns only the Marketplace Sales Fee. It would not reduce or remove the 1% Order Protection contribution.

For how the allowance and protection interact with your payout, see [Getting paid](/help/selling/getting-paid). For how protection works for buyers, see [Order protection](/help/buying/order-protection).

## When policy values change

This page reads the effective policy values when it loads. If a scheduled revision is within 30 days, the page shows its effective date before the change takes effect.
