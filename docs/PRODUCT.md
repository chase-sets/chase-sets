# Chase Sets Product Brief

Chase Sets helps people buy and sell trading cards, collectibles and gaming merchandise at every price point. Making small orders profitable at volume is a competitive advantage, not a limit on what belongs in the marketplace. A high-value graded card needs evidence about the specific copy; a bulk order of inexpensive singles needs accurate quantities and economical shipping.

**Launch scope:** Start with trading card singles at every price point, graded cards and sealed products such as booster boxes and collection boxes. Design the catalog for other merchandise, but do not make support for those categories a launch requirement.

These are product goals, not a list of features already available.

## Seller Workflow

1. Connect existing sales channels and authorize the updates Chase Sets may make.
2. Import and reconcile inventory against exact products. Leave ambiguous matches for review.
3. Automate pricing and publication only within the seller's standing authorization, goals and margin limits. Obtain any required confirmations before publishing.
4. Record orders across channels without overselling or counting a sale twice.
5. Pick, pack, ship and reconcile orders efficiently, including in batches.
6. See actual proceeds after fees and shipping. Distinguish profit from proceeds when acquisition or other costs are unknown.

Show sellers what needs a decision, what is still running and what has already succeeded.

## Buyer Workflow

Find the exact product and compare condition, evidence, availability and delivered price. Build an economical cart across sellers, see the full cost before paying and receive the purchases reliably. Buying and selling are roles in a transaction, not separate kinds of account.

## Agent-First Administration

Operators should be able to delegate set imports, product corrections and routine catalog publication without signing in to a dashboard for each task. Agents, scheduled jobs and human interfaces use the same domain commands and queries. Cover the capability, not the sequence of clicks.

For example, an authorized agent can propose new products from an approved source, publish exact matches within policy and return conflicts for review. Attribute changes to the actor and grant, enforce revocation and spend limits, and make retries safe. Human-only decisions and explicit approvals stay with the operator.

## Merchandise Model

Separate the Catalog Item, its resolved Product variants, the physical Inventory Item and the Listing. An ordinary new category or grading company should not require a deployment.

- A raw and a graded copy can share a printing. Grade and grading company distinguish the graded Product; the certificate identifies the copy. See [Graded Card Data Model](../bounded-contexts/catalog/docs/graded-card-data-model.md).
- A sealed box can describe its [Product Contents](../bounded-contexts/catalog/docs/product-contents-contract.md) without creating loose inventory.
- A hoodie can vary by size and color, a plushie by size, a figurine by edition and sleeves by pack count. None should require a card number, rarity or set.

Keep blueprints, fields, options, references, measurements, policy values and bounded provider mappings in data. Keep identity rules, validation, permissions, state transitions, pricing calculations and provider-specific behavior in typed code. New behavior warrants code, not an expression language in a settings screen.

## Marketplace Economics

### Fee Model

Selling-account marketplace economics:

- Commercial Terms owns seller-side marketplace fee policy.
- Marketplace owns seller confirmation before listing publication or offer acceptance.
- Ordering consumes confirmed Marketplace snapshots when creating orders.
- Fees should be predictable and sustainable across price points, including for low-value orders.

See [Marketplace Sales Fee Confirmation](../bounded-contexts/marketplace/docs/marketplace-sales-fee-confirmation.md) for implementation rules.

Purchasing-account responsibilities:

- Buyer marketplace checkout fees, owned by Payments policy
- Shipping costs (adjusted by rebate model)

Shipping model:

- Buyer pays shipping based on weight or method
- Shipping rebate applied to reduce effective cost
- Rebate capped at approximately 5% of order value

### Economic Design Goals

The marketplace is designed to incentivize:

- Larger orders
- Multiple items per seller
- Consolidated shipping
- Multiple bids or purchases per buyer

The marketplace aims to minimize:

- Negative-margin transactions
- Shipping losses on low-value cards
- Excessive payment processing overhead

### Guiding Principles

- Marketplace economics must remain **sustainable for selling accounts at scale**
- Fees should be **predictable and transparent**
- Purchasing accounts should experience **lower total landed cost** compared to competing platforms
- The system should naturally reward **efficient behavior**, not rely solely on rules or penalties

## Account Role Guidance

- Do not create buyer-only or seller-only account identities, profile classes, or product journeys.
- Use account language for identity, permissions, onboarding, inventory, listings, wallet, and account settings.
- Use buyer/seller language only for transaction roles, transaction projections, and policy copy where the role is part of the commercial fact.
- Treat Stripe onboarding, payout readiness, tax identity, terms acceptance, and verification as account capabilities that enable selling activity, not as a seller identity.
