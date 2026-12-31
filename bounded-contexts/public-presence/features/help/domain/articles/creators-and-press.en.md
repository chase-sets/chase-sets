---
slug: creators-and-press
path: /press
title: Creator and press fact sheet
description: "One page for creators and press: what Chase Sets is, how access works, the draft Founders offer, live marketplace fees, and Order Protection."
audience: buyer
category: getting-started
reviewedAt: "2026-12-25"
citedPolicies: ["commercial-terms.marketplace-sales-fee-schedule", "commercial-terms.checkout-processing-fee"]
relatedFlows: []
claimCategories: ["fees", "protection"]
promiseTable:
  - claim: Published fee figures resolve from the current ratified policy documents.
    issues: ["#4353"]
    tests: ["bounded-contexts/public-presence/features/help/api/public-policy-values.test.ts", "bounded-contexts/public-presence/features/help/domain/resolve-article-policy-values.test.ts"]
  - claim: "Access is by invitation: the waitlist feeds numbered beta invite waves, with no promised dates and no guaranteed invitation."
    issues: ["#8371", "#12783"]
    tests: ["bounded-contexts/public-presence/features/waitlist/domain/wave-policy.test.ts", "bounded-contexts/auth/support/api-support/register-routes.test.ts"]
  - claim: Every order includes a 1% Order Protection reserve contribution without a separate buyer fee line.
    issues: ["#4098"]
    tests: ["bounded-contexts/ordering/features/orders/domain/policies.test.ts", "bounded-contexts/settlement/features/wallets/integrations/payment-source/payment-source-projection.test.ts"]
---
## What Chase Sets is

Chase Sets is a trading card marketplace where one account can buy and sell. The launch lineup focuses on trading card singles at every price point, graded cards, and sealed products such as booster boxes and collection boxes.

The first five games are Pokémon (English and Japanese), Magic: The Gathering, Yu-Gi-Oh!, Disney Lorcana, and One Piece Card Game. Product selection will vary by game. Early access is by invitation, and the waitlist is open.

## How access works

- Access is by invitation.
- Anyone can join the waitlist to request early access.
- Invitations go out in numbered beta waves.

Invite waves are gated on operational readiness between waves. Chase Sets does not promise a launch date, per-wave dates, or an invitation for everyone on the waitlist.

## The Founders offer is a draft

The Founders offer is a draft under review and is not in effect. Please do not describe it as a current discount, badge, or benefit. The draft proposes a 60-day 0% seller-fee window that would start with beta access, and up to 500 numbered founder badges. The complete draft terms are published at [Founders offer terms](/founders).

## Marketplace fees

Fee figures on this page are read live from the published policy documents, not copied into the text:

- Standard sales fee for every account type: {{policy:marketplace-sales-fee.standard.bps}} of the item price plus {{policy:marketplace-sales-fee.standard.fixed}}, capped at {{policy:marketplace-sales-fee.standard.cap}} per item. The fee is rounded up to the next cent for each item.
- There is no separate listing fee.
- Buyer checkout processing: {{policy:checkout-processing-fee.card.bps}} plus {{policy:checkout-processing-fee.card.fixed}} by card, {{policy:checkout-processing-fee.bank-account.bps}} plus {{policy:checkout-processing-fee.bank-account.fixed}} by bank account, and {{policy:checkout-processing-fee.platform-credit.bps}} plus {{policy:checkout-processing-fee.platform-credit.fixed}} with Chase Sets credit.

The full schedule and how listing-time fee locks work are on the [marketplace sales fee schedule](/sales-fees).

## Order Protection

Every order includes Order Protection — funded at 1% of item value and never itemized as a separate buyer fee. How safeguards apply across payment, fulfillment, disputes, and payouts is documented in [Order protection](/help/buying/order-protection).

## Graded cards

Graded listings require a certification number and photos of the front and back of the slab. A number format check is not verification with the grading company. Chase Sets does not look up certificates with the grader.

## Open offers

Open offers are not public yet. An open offer lets a buyer name a price for a specific card so a seller can accept it without waiting for a search.

## About the founder

Chase Sets is founder-built: the founder buys, sells, and ships trading cards himself, and the fee math and policies stay public instead of buried in fine print. Founder interviews and quotes are available on request.

## Creator and press contact

Email [support@chasesets.com](mailto:support@chasesets.com) for creator partnerships, press questions, screenshots, logo files, and interview requests, or use the [contact page](/contact). Apart from a rounded waitlist count on the home page, Chase Sets does not publish user or sales counts during prelaunch, so please do not cite traction numbers from third parties.
