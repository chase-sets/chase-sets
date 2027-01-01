# Marketplace Domain Glossary

## Listing Published

**Listing Published** records the listing identity, its seller account and the server's
publication time (`publishedAt`). Historical empty and nested-only publications remain
replayable. Repricing an already active listing does not emit another publication.

## Listing Certification Number Set

**Set Listing Certification Number** (`SetListingCertificationNumber`) validates a certification number against the
active Listing Evidence Policy for a never-published graded Listing. **Listing Certification Number Set**
(`marketplace.listing.certification-number-set`) records only the new `certificationNumber`; it does not change the
grading company or grade. A graded draft can be created with no number, by an Inventory import or by the seller from
stock kept without one, but the seller must set one before the Listing can be published. An Inventory import gives the
draft the number Inventory recorded only when the imported row made the item itself, as adding a graded card from an
eBay listing does, and only when the number holds the [Certificate Number Format](#certificate-number-format). A row
that only added to an earlier item may be another card, so its draft has none. A channel-only Listing is never created
without one.

## Marketplace Mutation Attempt

A **Marketplace Mutation Attempt** binds one opaque command identity to its actor, target and canonical request. Marketplace records its first result atomically with the business facts. An exact replay returns that result without another command; a changed request conflicts. Owner lookup is read-only and never treats connectivity or projection presence as command success.

## Offer Payment Authorization

An **Offer Payment Authorization** records a buyer's payment source (Wallet balance, a ready card or bank account, or balance followed by that instrument) and consent to automatically charge each Offer accepted while the authorization is active. Each buyer has one authorization; authorizing a new source or resuming creates a new generation. Marketplace publishes standing without revealing the source.

## Buyer Payment Instrument

A **Buyer Payment Instrument** is Marketplace's account-scoped mirror of a Payments checkout instrument. It describes eligibility and display information, not provider credentials or the authority to charge it.

## Inventory Draft Listing Message

An **Inventory Draft Listing Message** is the recursively closed, versioned committed-row snapshot defined by `contracts/inventory-draft-listing`. Its message identity is the Inventory import-row identity; the target draft identity is derived from that row, never supplied by delivery. Trusted delivery authority must match its tenant, account and acting User.

## Inventory Draft Listing Receipt

An **Inventory Draft Listing Receipt** is Marketplace's immutable acceptance result. Draft creation, inventory-listing registration facts and this durable receipt commit in one Marketplace transaction. Exact replay reads the original receipt without updating supply projections, repricing, creating another draft or publishing. A changed snapshot, authority or version cannot replace it. An untouched matching direct-port draft may acquire its first receipt without another creation fact. Its `source` is `message` for a new draft or `legacy-draft` when an existing direct-port draft is reconciled.

Rollout installs the durable receipt migration and compatible reader/consumer before Inventory produces messages. Existing direct callers remain valid until the Inventory delivery slice switches them over. Rollback must pause delivery before removing a consumer, retain the migration ledger entry, receipt table and immutability trigger, and reconcile possible-send loss by reading the same message identity. Receipts have no retry expiry and are not swept with staging data.

## Inventory Draft Listing Unavailable Diagnostic

An **Inventory Draft Listing Unavailable Diagnostic** is one of the closed, secret-free causes attached to a retryable Inventory Draft Listing consumer result: `listing-rejected`, `shipping-measure-pending`, `unexpected-failure`, `receipt-ledger-not-ready`, or `consumer-unbound`. It describes the retryable boundary without retaining exception messages, causes, identifiers, or payload data. Deterministic message conflicts carry no diagnostic.

## Review Opportunity Fact

A **Review Opportunity Fact** is Marketplace's versioned, content-free snapshot of both review directions for one Order. Each slot is explicitly absent or carries the canonical eligibility instant, effective deadline, submission and hold state, active Review id, and nullable active reveal instant. The active reveal instant records publication of the active Review; a hold still suppresses its visibility. No rating, feedback, response or private Support reason crosses this contract.

Durable publication generations, source checkpoints and rebuild generations identify the snapshot's provenance. Publication and acknowledgement commit together; historical backfill and later canonical writes use the same publication path. Consumers compare the published absolute deadline to server time, without owning review-window or hold policy.

This glossary defines the canonical terminology for the Marketplace bounded context.

Browse, search, filters, and item detail terminology are owned by the Discovery bounded context.

Aggregate language and projection language may differ. The Marketplace aggregate is `Offer`; account-submitted projections use `Submitted Offer`, and matching-supply projections use `Offer Match`.

## Listing

A **Listing** is a seller-published offer to sell a specific product at a defined price and quantity.

Notes:

- Listings are owned by Marketplace.
- Listings reference one `CatalogItemId`, one `ProductId`, and one normalized selection snapshot.
- Listings reference inventory availability but do not own stock truth.
- A Listing of graded stock carries `gradedCard`. Inventory's glossary owns the term and the rule for reading it: see [Graded Item Details](../inventory/GLOSSARY.md#graded-item-details).

## Publication Scope

**Publication Scope** is the immutable choice made when creating a Listing: `native` (the default) or `channel-only`.

## Channel-Only Listing

A **Channel-Only Listing** is created as a draft with native visibility disabled and native fee state not enrolled. Its complete normalized amount and ISO-4217 currency pair is a hidden reference price, not native publication or channel activation authority. Creation resolves no native Terms or fee quote and enrolls no fee lock. Native publication, Resume, price, purchase-limit and capacity commands refuse it; withdrawal remains available and terminal. Channel target acceptance and activation are separate capabilities.

## Accepted Target Price

An **Accepted Target Price** is Marketplace's immutable complete amount/currency pair for one Listing and channel connection. It retains the accepting User, time, source event, Listing and target revisions, seller-reference decision and captured connection identity. Equal amounts with different authority remain different acceptances. Pricing evaluation is not enrolled in channel-only acceptance.

## Channel Activation

**Channel Activation** makes a channel-only draft active for an exact accepted connection target and Inventory allocation revision. It does not publish natively, enroll a native fee lock or clear a pause. Other connection targets remain independent.

## Listing Request Result

A **Listing Request Result** binds a complete command fingerprint and real principal to immutable authorization evidence and the committed aggregate snapshot. The result and Listing events commit atomically. Inventory authority also requires the original consumer-local Request Terminal, opened with its complete durable reservation manifest and committed only by the shared fenced append. A failed or interrupted preparation is aborted through that same terminal on recovery, never released by elapsed time. An exact retry returns the original committed result before recapturing authority; changed input conflicts.

## Listing Price

A **Listing Price** is the seller-authored pair of a normalized decimal amount and an uppercase three-letter ISO-4217 currency code. Marketplace records both members together at one Listing stream version. A historical amount without currency is an incomplete Listing Price and is never assigned a default or inferred denomination.

## Listing Evidence

**Listing Evidence** is the typed, policy-classified evidence collection attached to a Listing. Its current entries are seller-supplied images.

Notes:

- Listing Evidence is owned by Marketplace.
- Evidence image uploads are normalized into Chase Sets-owned WebP asset variants before storage.
- Evidence metadata is recorded on Marketplace Listing events; raw image bytes are stored in the environment asset bucket.
- Publication and Offer Acceptance evaluate the current evidence against the Listing's resolved requirement snapshot.

## Listing Evidence Policy

A **Listing Evidence Policy** is the versioned Marketplace policy document that resolves stable Catalog identities and Marketplace facts into additive Listing Evidence Requirements.

Notes:

- A Policy Version has an immutable policy hash, effective interval, and audit history.
- Matching Policy Rules combine additively in stable priority and rule-id order; later rules do not silently replace earlier requirements.
- Activation requires validation, a semantic diff, a Policy Impact Preview, an explicit effective time, and impact acknowledgment.

## Policy Rule

A **Policy Rule** is one named selector-and-outcome clause in a Listing Evidence Policy. Selectors use stable Catalog item, Product, Blueprint, Category, Dimension and Option identities or typed Marketplace facts such as graded-item presence, price band, and seller trust or risk. An outcome adds to the Listing Evidence Requirement and may set a [Certificate Number Format](#certificate-number-format).

## Certificate Number Format

A **Certificate Number Format** is the minimum and maximum count of digits that a Policy Rule sets for the certification number of a graded Listing. Marketplace applies it when either Publication Scope creates a graded Listing with a number, and when a seller sets a number before publication. A number that breaks it is refused, except on a draft an Inventory import makes: that draft is made without the number.

Notes:

- Only a Policy Rule that selects at least one Option can set one, so a format follows the selected Grading Company Option and never the `gradingCompany` text.
- Every format set by a matching Policy Rule must hold. Where none matches, any non-empty certification number without control characters is accepted. A number a seller sets before publication is also at most 64 characters.
- A format is not part of the Listing Evidence Requirement or its snapshot.

## Listing Evidence Requirement

A **Listing Evidence Requirement** is the resolved minimum photo count, named Evidence Slots, image constraints, seller-trust conditions, and buyer-acknowledgment posture produced by matching Policy Rules.

## Listing Evidence Requirement Snapshot

A **Listing Evidence Requirement Snapshot** is the immutable policy identity, policy hash, matched rules, explanation codes, resolved requirements, and requirement hash recorded on a Listing. Marketplace refreshes it from stable Listing, Catalog, and seller facts before publication and Offer Acceptance, then evaluates the current evidence against that exact snapshot.

## Evidence Slot

An **Evidence Slot** is a policy-defined named view such as condition, slab, front, or back, with optional minimum pixel dimensions and maximum evidence age.

## Policy Impact Preview

A **Policy Impact Preview** is the deterministic count and bounded sample of existing Listings whose resolved Listing Evidence Requirements would change under a validated draft. Its hash is acknowledged at activation so stale validation cannot be activated.

## Buyer Offer Policy

A **Buyer Offer Policy** is one buyer account's explicit, versioned authority for selected native Offers to follow the market within one currency and buyer limits. A draft grants no authority. Active policies may admit managed changes and acceptance only with the installed enforcement capability; paused and terminal stopped policies admit neither. Offer membership is permanent, even after stop or a scope revision, and never silently becomes an ordinary fixed Offer again. A fresh exact-version preview and consent are required for activation, resume and authority revision. Policies do not make Offers expire or change accepted Orders.

## Offer Policy

**Offer Policy** is the account-neutral API, slice and stream name for Buyer Offer Policy. Buyer identifies the transaction role of the consenting account, not a separate account capability or class.

## Maximum Unit Item Amount

The **Maximum Unit Item Amount** is the buyer-consented ceiling on one selected Offer's per-unit item price. It is not a checkout total and excludes later shipping, fees and tax.

## Offer

An **Offer** is an account-submitted purchase proposal for a specific product, price, and quantity submitted as marketplace-wide demand.

Notes:

- Offers are owned by Marketplace.
- Offers reference one `CatalogItemId`, one `ProductId`, and one normalized selection snapshot.
- In v1, offers are not tied to a specific seller, listing, or inventory item until accepted.
- Any signed-in account may submit product-scoped offers; offer submission does not require listing, inventory, or seller-management permissions.
- Submitted offers are public marketplace-wide demand on product detail surfaces. Public offer rows expose the same account-level attribution style as public listings and must not expose shipping destinations or private contact details.
- Accounts see their submitted demand as **Your offers**.
- Offers may be captured through Checkout Offer Intent, but Marketplace remains the owner of validation, lifecycle, visibility, matching, and acceptance.
- An Offer Match is a visible Offer on a Product the account could fill: from an active Listing in the Offer's currency, or from an inventory item with available quantity. A Match suggests a fill; it does not tie the Offer to a Listing, and an account never matches its own Offers. When both sources qualify, the Listing wins.
- Accepting or declining an Offer Match needs a Listing. An inventory Match links to the new-Listing form prefilled with the item and the Offer's price; once listed, the Offer becomes a Listing Match.
- Offer Match source lists can add selected offers to Checkout Sell List; Checkout owns durable Sell List review state.
- Discovery Product Alerts may consume limited offer demand signals for subscribed accounts without exposing buyer identity or full Offer detail.
- When accepted, an offer leaves public marketplace-wide demand and becomes a commitment input for the selling account in Ordering.

## Offer Status

**Offer Status** is the buyer-visible lifecycle state of an Offer: Open (`submitted`), Paused (`paused`), Withdrawn (`withdrawn`) or Accepted (`accepted`).

Notes:

- Only the Offer's buyer can Pause, Resume or Withdraw it. Pause holds an Open Offer until the buyer Resumes it; a paused Offer can still change its fixed price and returns at that price.
- Only Open Offers are visible to sellers, product pages, search, Sell Lists, Pricing and Product Alerts, and only Open Offers can be accepted: accepting a Paused or Withdrawn Offer fails as `offer_not_open`. An already Accepted Offer keeps its existing behavior: the accepting seller's retry for the same Listing returns the original acceptance, and any other acceptance fails as `offer_already_accepted`.
- A command that would not change the status (Pause while paused, Resume while Open, Withdraw while withdrawn) changes nothing.
- Resuming an Offer does not send a new Product Alert.
- The internal pre-submit `draft` state is not an Offer Status buyers see.

## Offer Withdrawal

An **Offer Withdrawal** is the buyer's terminal decision to end an Open or Paused Offer.

Notes:

- A withdrawn Offer can never be resumed, re-priced or accepted; the buyer submits a new Offer to bid again.
- Offer Withdrawal is distinct from Buying Budget availability ([#8646](https://github.com/chase-sets/chase-sets/issues/8646)), which never changes an Offer's status.

## Limited Offer Demand Signal

A **Limited Offer Demand Signal** is the restricted fact that submitted demand exists for a Product and satisfies a Product Alert price threshold.

Notes:

- Marketplace owns the underlying Offer and full Offer visibility policy.
- Discovery Product Alerts may use limited offer demand signals for notifications.
- Limited offer demand signals do not expose buyer identity, shipping destination, or full Offer detail.

## Listing Status

**Listing Status** is the lifecycle state of a listing.

Examples:

- Draft
- Active
- Paused
- Withdrawn
- Sold Out

## Offering Everything in Stock

A Listing **offers everything in stock** (`followsStock`) when its seller sets no quantity. Its quantity cap rises on its own as stock is added or freed, or another Listing for the item gives units back, so the seller never edits the Listing to sell new copies. A Listing with a quantity keeps that limit, and sells it down.

## Sold-Out Quantity

A **Sold-Out Quantity** is a quantity the seller set that Orders and channel sales have used up. Its Listing is paused with the reason `quantity-sold`, offers nothing even while Inventory still has stock, and keeps its last quantity cap only as a record. It goes back on sale when a cancelled Order or a cancelled channel sale gives units back or the seller sets a new quantity, unless something else keeps it off sale. It isn't an [Inventory-Capacity Pause](#inventory-capacity-pause): stock coming back doesn't end it.

## Unlisted Stock Review

An **Unlisted Stock Review** is a seller's one pass over stock that has units left to sell and no Listing, not even a draft or a paused one. Pricing works out an opening price for each item from the seller's own rules. The seller can type a price or leave an item out, then confirms the revision they read. Confirming puts every item with a price on sale, offering everything in stock. Prices older than a day must be worked out again first, and repeating a confirmation lists nothing twice.

## Inventory-Capacity Pause

An **Inventory-Capacity Pause** is a system pause of a previously active Listing when Inventory has nothing left for it to sell: no stock at all, or none beside the other active Listings on the same item. A lone Listing with some of its quantity left stays active. Its `inventory-capacity` provenance is distinct from seller, policy and channel pauses. Reconciliation restores only still-capacity-paused native Listings that fit beside the active ones and pass current publication checks, preserving identity, price, quantity cap and Fee Locks. Blocked recovery stays actionable in Listing attention and detail until recovery or a superseding seller action. Historical missing reasons are never inferred to be capacity pauses.

## Fee Lock

A **Fee Lock** is the immutable Commercial Terms formula snapshot bound to a Listing identity for a defined number of units. Marketplace records the percentage, fixed amount, per-item cap, Shipping Allowance, schedule/agreement source, and resolution time; Ordering copies the resulting locked fee amounts into the Order fact consumed by Settlement.

## Fee-Lock Tranche

A **Fee-Lock Tranche** is a contiguous quantity of units on one Listing that shares one Fee Lock. Listing creation makes the first tranche. Increasing quantity adds a tranche at current Commercial Terms without changing earlier tranches. Quantity reductions retire the most recently added units first, and retired capacity never regains its former lock. Units an Order or a channel sale takes from a quantity the seller set also leave the newest tranche first; if an Order is cancelled before it ships, or the channel cancels its whole order, they return with the terms they had.

## Lock-Preserving Mutation

A **Lock-Preserving Mutation** changes a Listing without changing its identity or locked terms. Price edits requote every tranche from its own locked formula. Purchase-limit edits, Listing Evidence additions, pause, automated unlisting, and resuming the same Listing preserve its Fee Locks.

## Lock-Breaking Mutation

A **Lock-Breaking Mutation** requires a new Listing identity and current Commercial Terms. Withdrawal is terminal; relisting, delete-and-recreate behavior, inventory-item substitution, Product substitution, and condition-selection substitution must create a new Listing. Marketplace has no command that mutates those identity fields in place.

## Listing Evidence Readiness

**Listing Evidence Readiness** is Marketplace's generic decision that the current active evidence and seller-trust facts satisfy every clause in a Listing Evidence Requirement Snapshot. Readiness uses stable machine codes and never infers requirements from condition labels or other display text.

## Seller Listing Availability

**Seller Listing Availability** is the account-wide Marketplace overlay that records time away for Listings and Offers independently.

Notes:

- Seller Listing Availability is owned by Marketplace.
- Turning it off does not mutate individual Listing Status values.
- Offers away hides submitted Offers from sellers and prevents acceptance of those Offers, without changing Offer Status. The buyer still sees them on Your offers.
- Offers-only away does not hide the account's Listings or prevent the account from accepting other buyers' Offers.
- While off, active listings are hidden from buyer browse and purchase flows, direct listing URLs remain reachable as unavailable, and Offer Acceptance is disabled.
- Existing carts, checkout sessions, orders, payments, fulfillment, and account buying ability are not changed by this overlay.
- `availableAgainAt` is the authoritative Resume Instant: an optional timestamp asserted to be after the disable time, captured client-side from the seller's own local timezone. It is the only field an automated resume sweep may act on.
- `availableAgainOn` is a display-only date derived from `availableAgainAt` for continuity. A bare `availableAgainOn` with no `availableAgainAt` -- including every event recorded before the Resume Instant existed -- is informational only and never triggers an automatic resume.
- A seller may re-disable while already unavailable to change the reason or Resume Instant without an enable/disable flap; this emits a new disabled fact.
- Enabling records `enabledBy`: `"seller"` for an explicit seller action, `"scheduled"` for an automated resume. Events recorded before this field existed read back as `"seller"`.
- Disabling records `disabledBy`: `"seller"` for an explicit seller action, `"scheduled"` for the Away Window start sweep consuming its own pending window. Events recorded before this field existed read back as `"seller"`.

## Away Scope

**Away Scope** is what Away covers: Listings, Offers, or Listings and Offers. Each covered side keeps its own reason, provenance, and optional Resume Instant. A seller can replace the scope; internal disables never restore the other side.

## Resume Instant

The **Resume Instant** is the authoritative point in time when a covered side becomes eligible to return, recorded as `availableAgainAt` on its disabling fact.

Notes:

- The Resume Instant is owned by Marketplace.
- It is optional: absent means an indefinite away period with no planned return.
- It is captured client-side as the seller's own local start-of-day for their chosen return date; Marketplace never infers a seller's timezone server-side.
- Only a disabling fact that carries a Resume Instant participates in an automated resume; a bare `availableAgainOn` display date never does.

## Scheduled Restore

A **Scheduled Restore** is the automated enable the auto-resume sweep issues once a Resume Instant has passed. It records `enabledBy: "scheduled"` on the resulting Seller Listing Availability enabled fact, distinguishing it from a seller-initiated enable.

Notes:

- A Scheduled Restore is owned by Marketplace.
- The sweep is compare-and-swap protected: if the seller re-disables or pushes the Resume Instant forward between the sweep observing an account as due and its enable command reaching the aggregate, the command no-ops rather than overriding the seller's own concurrent action.
- A Scheduled Restore emits a seller notification ("Your listings are live again") from the enabled fact itself, not from the sweep runner, so replays and read-model rebuilds never re-notify.
- An **Away Window** (below) is a second trigger for a Scheduled Restore: once its start sweep disables the account with the window's `endsAt` as the Resume Instant, the end boundary rides this same sweep back to available.

## Seller Order Capacity

**Seller Order Capacity** is the account-level Marketplace setting that records a seller's Order Capacity: the maximum number of concurrently Open Orders the account will accept before new order intake pauses.

Notes:

- Seller Order Capacity is owned by Marketplace; Order Capacity is the ubiquitous-language term for the cap this setting records.
- The setting is scoped by account id and is event-sourced on a Marketplace-owned stream. `maxOpenOrders: null` means unlimited, the default -- no stream exists until a seller sets a cap for the first time.
- Setting a cap requires a whole number of at least 1. Re-setting the same value is a no-op; changing it emits a fresh fact. Clearing returns the account to unlimited.
- Ordering owns Open Order truth and Order Capacity enforcement: it computes At Capacity and refuses new cart orders, and Marketplace asks it for a place before an Offer is accepted. An accepted Offer is a binding sale and always gets its order, so Open Orders can still exceed the cap.
- This setting never gates in-flight orders, payments, fulfillment, refunds, or the account's buying ability -- only new order intake.

## Order Capacity

**Order Capacity** is the seller-set maximum number of concurrently Open Orders a seller account will accept before new order intake pauses, recorded by Seller Order Capacity.

## Open Order

An **Open Order** is an order that has been created and is neither cancelled nor dispatched, used as the numerator against Order Capacity. Open Order truth and counting are owned by Ordering.

## At Capacity

**At Capacity** is the seller state when Open Order count meets or exceeds Order Capacity: new order intake pauses while everything already in flight proceeds unaffected. At Capacity is computed and enforced by Ordering, analogous to Seller Listing Availability but driven by order volume rather than a seller-declared away period.

## Away Window

An **Away Window** is a seller-scheduled future away period on Seller Listing Availability. It records a scope, a start instant and an optional end instant, so the covered sides disable and resume automatically. Old windows without a scope cover Listings only.

Notes:

- An Away Window is owned by Marketplace and lives on the Seller Listing Availability aggregate -- it is part of the same lifecycle, not a separate concept.
- At most one pending window may exist per account at a time. Rescheduling is cancel-then-schedule; there is no amend command.
- Scheduling requires the account to currently be `available`; `startsAt` must be in the future and, when present, `endsAt` must be strictly after `startsAt`. An indefinite window (`endsAt` absent) goes away and stays away until a manual enable.
- The Away Window start sweep disables the account once `startsAt` has passed, carrying the window's `reasonCategory` and `endsAt` forward as the Resume Instant, with `disabledBy: "scheduled"`. The disable consumes the pending window.
- A manual seller disable while a window is pending pre-empts it: the window is explicitly cancelled (a `.away-window-cancelled` fact), not silently dropped -- one source of away-state truth.

## Report

A **Report** is an account or visitor submission that flags Marketplace content for Trust & Safety review.

Notes:

- Reports are owned by Marketplace.
- Reports are grouped by reported target and reporter; one reporter may report the same target once.
- Listing Reports from signed-in accounts can automatically unlist an active Listing when the distinct-reporter threshold is reached. A visitor's Report, including one from a guest checkout, never counts toward it: it goes to the moderation queue, where a person decides. The Listing Report Auto-Unlist Policy holds the threshold and the window.
- Review Reports require an authenticated account, use a structured reason with an optional explanation, and never automatically remove the Review.
- Review reporting is independent of Scoring Disposition and Review Response: reporting does not change either fact, and neither fact changes reporting eligibility.
- Platform Operations consumes Report facts to render the operator moderation queue, but Marketplace owns report capture and listing visibility consequences.

## Listing Report Auto-Unlist Policy

The **Listing Report Auto-Unlist Policy** is the Marketplace platform policy (`marketplace.listing-report-auto-unlist`) that holds how many distinct signed-in accounts, inside how many days, automatically unlist an active Listing.

Notes:

- `distinctReporterThreshold` is a whole number from 2 to 100 and `windowDays` is a whole number from 1 to 90. A threshold of 1 is not allowed: one account could unlist any Listing.
- With no active policy document, the terms are 3 distinct reporting accounts inside 7 days.
- Trust & Safety revises the policy through the Policy Console. Each evaluation of a Listing Report reads the policy once, at the time of the evaluation, so one revision decides both numbers and a revision applies from the next evaluation, including the retry of a Report stored earlier. Nothing re-evaluates Listings when the policy is revised.
- The automatic removal records the threshold it used and the count of distinct reporting accounts. The window in force is reproduced from the policy's document history at the time the removal event was recorded, which is the time of the evaluation. That is not the event's `autoUnlistedAt`, which carries the sourcing Report's submission time, or the Listing's activation time when that is later, and can predate a revision.
- Review Reports do not depend on this policy.

## Offer Status

**Offer Status** is the lifecycle state of an offer.

Examples:

- Submitted
- Accepted

## Commerce Commitment Request

A **Commerce Commitment Request** is the integration fact emitted when Marketplace determines an accepted purchase should become an order.

## Offer Acceptance

**Offer Acceptance** is the selling-account action that ends marketplace-wide demand visibility for an offer and emits the fact Ordering uses to create an order.

## Offer Decline

An **Offer Decline** is a seller's private hide of one marketplace-wide Offer across that seller's matching Listings. It does not hide the Offer from other sellers, end the Offer, count toward a buyer limit, or start a cooldown.

## Review

A **Review** is the full post-transaction evaluation record one account records about another, scoped to a single order.

Notes:

- Reviews are transactional and require an `OrderId`.
- A Review contains a numeric Review Rating (integer `1` through `5`) and optional written Feedback.
- A review is always attached to an Order, never directly to a listing or shipment.
- Only accounts that were counterparties on the same completed order may review each other, with at most one active review per order, per direction.

## Review Response

A **Review Response** is the single public response the reviewed account may attach to a revealed, active Review. It appears with the Review wherever that Review is presented; it is not a thread, cannot receive nested replies, and remains subject to moderation. A held or private Review cannot receive or expose a response.

## Review Eligibility

**Review Eligibility** is the order-lifecycle fact that determines whether a transaction can support directional feedback. Delivery establishes eligibility by default. A seller-responsible cancellation can establish buyer-to-seller eligibility without delivery once the cancellation is recorded; a buyer-caused, mutually agreed, external, or indeterminate cancellation does not automatically establish it.

## Review Opportunity

A **Review Opportunity** is Marketplace's canonical state for one direction of feedback on an Order. It combines Review Eligibility, the effective submission deadline, submission and hold state, and the active Review and its reveal instant when present. A Review Opportunity Fact publishes both directions without transferring ownership of eligibility, clock, hold, or reveal policy to consumers.

## Review Hold

A **Review Hold** is Marketplace's order-scoped record that one or more review-affecting Support requests are open. Each request is identified by its stable Support request id and holds both review directions unless Support explicitly identifies narrower directions. The first open request places the affected directions on hold; further concurrent requests extend that hold without pausing time again; the final terminal request releases it. Duplicate, reordered, and replayed facts converge, including a terminal fact that arrives before its open fact. Reopening a terminal request with a later open timestamp starts a new hold.

While held, feedback cannot be submitted, revealed, changed, withdrawn, replied to, reminded, published, or counted in reputation aggregates. Already revealed feedback becomes private until release, while its stored content remains unchanged except through moderation. The public state is the neutral **Review paused** status and never reveals the Support request, allegations, remedy, responsibility, or either party's feedback content.

## Paused Review Clock

A **Paused Review Clock** preserves the remaining submission time when a Review Hold begins. Only the first concurrent hold pauses the clock. When the final hold ends, Marketplace sets the effective deadline to the greater of the preserved remaining duration or 14 days from release. A clock that expired before the hold is not revived, a submitted direction receives no second submission opportunity, and a later reopen pauses the then-current remaining duration. Reminder eligibility is re-armed once for each completed hold cycle.

## Directional Review Disposition

A **Directional Review Disposition** is Marketplace's canonical policy decision for one reviewer and subject on an Order. It combines transaction eligibility, submission state (`allowed`, `held`, `expired`, or `ineligible`), visibility state (`double-blind-pending`, `held`, `revealed`, or `suppressed`), Scoring Disposition, a neutral reason code, and any effective submission deadline. Buyer and Seller are transaction roles, so the same Account may receive either direction on different Orders.

Support owns factual Resolved Responsibility (`seller`, `buyer`, `carrier`, `platform`, `shared`, or `undetermined`). Marketplace alone maps that fact to a Directional Review Disposition. Buyer-to-seller feedback is Included only for seller responsibility or normal completion; seller-to-buyer feedback is Included only for buyer responsibility or normal completion. All other resolved responsibility values are Context-only in both directions. A remedy, refund amount, return, replacement, or monetary outcome never determines the disposition.

## Review Scoring

**Review Scoring** is the deterministic, order-keyed policy projection that converts the complete versioned Support request history into separate buyer-to-seller and seller-to-buyer Scoring Dispositions. Its published fact carries the policy version, source fact versions, reason codes, and any fail-safe operational signal so Marketplace and downstream consumers rebuild the same rating impact without inspecting remedies.

## Scoring Disposition

A **Scoring Disposition** states whether an otherwise publishable Review is **Included** in aggregate reputation or is **Context-only**. Context-only Review text and rating may be displayed with neutral explanatory status, but its stars do not contribute to rating aggregates or rank/risk consumers. Scoring is binary: there are no fractional weights or hidden penalties. Moderation and double-blind reveal remain independent visibility decisions.

## Review Summary

A **Review Summary** is the canonical aggregate snapshot for an account derived from active, revealed Reviews. It distinguishes total published Reviews from the count of ratings Included in scoring, and derives averages and distributions only from Included ratings. Review summaries are projected read models, not emitted domain events.

## Seller Reliability

**Seller Reliability** is the marketplace-owned rolling-window view of a seller Account's objective, event-derived transaction-outcome behavior: On-Time Shipment Rate, Cancellation Rate, and the Seller-Responsible Issue Rate. It is a projected read model, not an emitted domain event, computed from `ordering`, `fulfillment`, and `support` events -- never from Review content, and never from data a party can unilaterally game. Behavioral standing measures seller-controlled outcomes: Support's factual responsibility classification is the attribution authority, so a remedy or refund the platform issued for a carrier, platform, buyer, shared, or undetermined cause never degrades the seller. Every metric carries a minimum-order-count display threshold; a metric with too few underlying orders is withheld rather than shown as a misleading rate. Metrics computed longer ago than the rolling window are counted again when read, so a seller who stops selling does not keep old figures. The seller's own dashboard shows the full metrics unconditionally; buyer-facing surfaces show only threshold-gated qualitative chips (never raw percentages), behind a rollout gate.

## On-Time Shipment Rate

**On-Time Shipment Rate** is the Seller Reliability metric measuring the share of a seller's dispatched shipments (in the rolling window) that dispatched within the platform's dispatch window of the order becoming ready for fulfillment.

## Seller-Responsible Issue Rate

**Seller-Responsible Issue Rate** is the Seller Reliability metric measuring the share of a seller's orders (in the rolling window) that had a resolved support outcome whose Support responsibility fact is `seller`. It is the responsibility-based replacement for the former refund-derived dispute rate: the numerator is a controllable-outcome measure, not a remedy tally. A seller-misdescription outcome counts once whether it was resolved by refund, replacement, or no monetary remedy; carrier, platform, buyer, shared, and undetermined outcomes never count; open requests never count; and multiple support requests on one order count that order at most once. A missing or unrecognized responsibility fact fails safe to exclusion and raises a missing-responsibility operational signal rather than being read as seller fault.

Where an externally-established product name must remain "dispute rate" (for example the seller dashboard label and its `dispute_rate` API field), that name still denotes this seller-responsible measure and must not be described as counting every dispute or every refund against the seller.

**Seller-Responsible Issue Rate** is distinct from two neighboring concepts that must not be conflated with it: the **Transaction Review Rating** (a Review Summary's average star rating, derived from party-authored reviews of an order) measures perceived experience, and **Support CSAT** (owned by the support-experience feedback slice) measures satisfaction with the support interaction itself. The Seller-Responsible Issue Rate is neither: it is an objective, event-derived count of orders the platform determined the seller was responsible for.

## Cancellation Rate

**Cancellation Rate** is the Seller Reliability metric measuring the share of a seller's orders (in the rolling window) the seller directly cancelled -- buyer-initiated and payment-deadline cancellations are not seller-caused and are excluded.

## Planned Seller Capacity And Time Away

These planned terms pre-register upcoming seller time-away language (the m127 seller time-away & capacity milestone cluster). They are not shipped behavior until their owning milestone adds events, read models, APIs, and UI. Seller Listing Availability, its Resume Instant, and Away Window, defined above, are already shipped and are the foundation these planned terms build on. Order Capacity, Open Order, At Capacity, and Seller Order Capacity moved out of this Planned section: the seller-set cap setting and its events are shipped (defined above); Open Order counting and At Capacity enforcement remain owned by Ordering as a later slice.

## Planned Reputation And Authenticity

These planned terms pre-register upcoming reputation and authenticity language. They are not shipped behavior until their owning milestone adds events, read models, APIs, and UI.

### Reputation Profile

A **Reputation Profile** is the planned Marketplace-owned public trust summary for an Account.

### Reputation Score

A **Reputation Score** is the planned normalized account trust score derived from eligible reputation signals.

### Reputation Band

A **Reputation Band** is the planned public range label that explains a Reputation Score without exposing private scoring inputs.

### Reputation Signal

A **Reputation Signal** is the planned source fact Marketplace may evaluate when updating account reputation.

### Reputation Event

A **Reputation Event** is the planned append-only Marketplace fact recording a reputation-relevant account outcome.

### Reputation Window

A **Reputation Window** is the planned time range over which reputation signals are considered current.

### Reputation Weight

A **Reputation Weight** is the planned scoring influence assigned to a kind of Reputation Signal.

### Reputation Adjustment

A **Reputation Adjustment** is the planned operator-reviewed change that corrects or annotates an account's reputation state.

### Reputation Hold

A **Reputation Hold** is the planned Marketplace risk block that pauses reputation display or reputation-sensitive actions during review.

### Reputation Appeal

A **Reputation Appeal** is the planned account request to review a Reputation Adjustment, Reputation Hold, or Reputation Band.

### Transaction Review Window

A **Transaction Review Window** is the planned period after eligible order completion when counterparties may submit a Review.

### Review Revision

A **Review Revision** is the planned edit record for review text, rating, response, or moderation outcome.

### Review Moderation

**Review Moderation** is the planned Marketplace workflow that hides, restores, or annotates Reviews under trust policy.

### Feedback Tag

A **Feedback Tag** is the planned structured label an account can attach to a Review.

### Account Trust Signal

An **Account Trust Signal** is the planned account-level input Marketplace may consume for trust, reputation, or listing publication decisions.

### Buyer Reliability

**Buyer Reliability** is the planned transaction-outcome reputation view focused on payment, cancellation, dispute, and offer behavior.

Seller Reliability, On-Time Shipment Rate, the Seller-Responsible Issue Rate, and Cancellation Rate moved out of this Planned section (m108, #4271): they are shipped behavior now -- see the main glossary body above.

Scheduled Restore moved out of this Planned section (m127 seller time-away audit's auto-resume sweep): it is shipped behavior now -- see the main glossary body above. Away Window also moved out of this Planned section (m127 seller time-away audit's scheduled-window feature): it is shipped behavior now -- see the main glossary body above.

Authenticity terminology (Authenticity Case, Authenticity Verdict, Verdict Reason Code, and related concepts) moved to the [Authenticity](../authenticity/GLOSSARY.md) bounded context ahead of the m109 Authenticity Check milestone (epic #4284); Marketplace does not own that vocabulary.

## Channel Inbound Clamp

A **Channel Inbound Clamp** is Marketplace's revision-fenced ownership record for Listings paused while a Channel cannot observe inbound sales; recovery restores only an unchanged, solely clamp-owned pause.

## Listing Enforcement Action

A **Listing Enforcement Action** is one immutable Marketplace fact that removes an active Listing from sale and has a never-reused `lea_` identity. It is distinct from Identity's Account Enforcement Action and never changes the Account.

Notes:

- The Listing aggregate owns removal. Each action records its closed source: `automatic-report-threshold` names the triggering `rpt_` Report, and `operator-unlist` names the `rca_` Reported Content action. The source is provenance only and grants no permission.
- The action is attributed to the Listing owner taken from the aggregate, never from a caller. Its time is the auto-unlist timestamp or the operator action's recorded time.
- A source removes a Listing at most once. A redelivered source is inert even after republish, a distinct later source removes again, and an identity is never reused for another source. Draft, paused and withdrawn Listings are not removed.
- The latest action stays current across republish and pause. Historical automated unlisting without an action identity remains valid and records none.
