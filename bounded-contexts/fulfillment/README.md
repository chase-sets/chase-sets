# Fulfillment Bounded Context

## Purpose

Fulfillment owns the physical execution of shipping and delivery.

## Owns

- Ship-from Locations
- Shipment
- Package assembly state
- Packing start and completion
- Packing slip preparation
- Shipping method selection
- Channel Shipping Preferences, one set per seller account, applied within the active postage policy's limits
- Label purchase references
- Tracking identifiers
- A seller's corrected ship-to address for a channel order, kept beside the marketplace's address and no longer than it
- Another label for a channel order that already has one, as a confirmed purchase of its own
- A return label for a channel order that left, from its buyer back to the seller, as a confirmed purchase that is no package of the order
- Dispatch and in-transit status
- What each dispute of an order's payment was last reported as, and the hold it puts on a shipment that has not left
- Delivery, loss, return, and exception handling
- Shipment cancellation before package preparation
- Return Shipment (buyer-to-seller and buyer-to-platform reverse movement) aggregate and read models
- Platform return-facility destination directory and immutable destination snapshots
- Reverse-shipment custody milestones, deadlines, and carrier exceptions
- Reverse-shipment linkage to the authorizing support request, remedy, order, outbound shipment, and affected order lines

## Does Not Own

- Order pricing
- Order cancellation decisions
- Payment capture logic
- Buyer refund execution
- Seller balances

## Ubiquitous Language

Fulfillment terminology is defined in [GLOSSARY.md](./GLOSSARY.md).
Buyer self-service purchase cancellation cutoff policy is documented in [Purchase Cancellation Cutoff](./docs/purchase-cancellation-cutoff.md).

## Core Aggregates and Process Managers

- Shipment
- Package
- Fulfillment Exception
- Return Shipment

## Incoming Dependencies

- Ordering for order readiness
- Identity for transaction-party account references
- Payments for fraud warnings, fraud reviews and payment disputes

## Operations

Postage provider configuration and label smoke checks live in [Postage Operations](../../docs/runbooks/postage-operations.md).

## Outgoing Integration Events

- `ShipmentCreated`
- `ShipmentPackingStarted`
- `ShipmentLabelAttached`
- `ShipmentCancelled`
- `ShipmentDispatched`
- `ShipmentDelivered`
- `ShipmentReturned`
- `ShipmentExceptionRaised`
- `fulfillment.return-shipment.requested.v2`
- `fulfillment.return-shipment.label-ready.v1`
- `fulfillment.return-shipment.carrier-accepted.v1`
- `fulfillment.return-shipment.in-transit-recorded.v1`
- `fulfillment.return-shipment.delivered.v1`
- `fulfillment.return-shipment.facility-intake-completed.v1`
- `fulfillment.return-shipment.facility-intake-corrected.v1`
- `fulfillment.return-shipment.duplicate-intake-scan-observed.v1`
- `fulfillment.unidentified-return-package.recorded.v1`
- `fulfillment.unidentified-return-package.reconciled.v1`
- `fulfillment.return-shipment.cancelled.v1`
- `fulfillment.return-shipment.expired.v1`
- `fulfillment.return-shipment.exception-raised.v1`

## Invariants

1. Fulfillment starts only after Ordering marks an order ready.
2. A single order may map to one or more shipments.
3. Tracking state is owned only in Fulfillment.
4. Fulfillment issues facts that may trigger refunds, but it does not execute refunds.
5. A shipment may be cancelled for buyer self-service cancellation only before packing starts.

## Feature Ownership

`shipments` owns the buyer and seller shipment routes, packing, and shipment command center.
`return-shipments` owns the admin Return Intake route. `seller-checkout-readiness` owns the seller shipping setup route and the platform-admin read and change of an account's shipping support. Shipping turns on by itself when an active account saves its setup; [Platform-Enabled Shipping Support](GLOSSARY.md#platform-enabled-shipping-support) has the rules, and what an admin does to stop one seller.
Each feature owns its request endpoints, route tests, English catalog, and manifest contributions.
The public `routes/` modules only re-export the feature routes; `context.source.mjs` composes the generated `context.json`.
The context client and server compose the feature clients using the transport and request forwarding shared by all three features.

## Channel Postage and the Native Host

Another Label (see the glossary) is confirmed by one private fact on its postage batch's stream,
`fulfillment.channel-postage-batch.confirmed-another`. Only channel postage reads that stream, in
the API and in the worker's follow-up of unfinished label purchases
(`fulfillment.channel-label-purchase-reconciliation`), and an API from before it refuses the
request instead of buying. No projection or native runner reads the fact.

It is released in two steps. The first teaches every API to read what another label leaves in the
postage ledger and to refuse safely: an order with any held or standing label is not ready for a
first label, no first label is bought beside one, a label that a recorded purchase replaces does
not ship, and a void names the label's own package. The second opens the purchase. A rollback must
stop at the first step. An API from before it would offer and buy a first label for an order whose
only standing label is another label, and would ship a replaced label. An API of the first step
cannot read a `confirmed-another` batch, so after a rollback to it an unfinished purchase of
another label is neither bought nor shown until the second step is back, and the label it
replaces does not ship meanwhile. The worker's follow-up cannot read its confirmation from the
first step either: it charges and buys nothing, leaves the purchase open and names it
`confirmation-unreadable` on each pass. A label already bought that way cannot be printed from the
first step. From the second step the follow-up finishes another label's purchase as it finishes a
first label's: it charges once what the carrier sold, closes a purchase that bought nothing, and
never buys. It also closes one that was recorded and never started once its price is more than 15
minutes old. A replacement it closes without a label lets the label it would have replaced ship
again. The seller can drop such a purchase sooner (`POST /drop`), which takes the claim a purchase
starts with, so a purchase is either started or dropped.

The package another label ships as is not named by its order's record: its id is on the label's
purchase (`packageId`). The native runners for channel records, order observations, tracking
outcomes and label voids take a package's id as given, so none needs a change. A runner that ever
derives a package from its record must read the purchase instead.

A Channel Return Label (see the glossary) is a ledger row of its own kind, `purchase-return-label`,
with no batch, no Channel Package and no event. Every read that ships an order, counts its labels
or writes tracking back asks for `purchase-usps-label`, so a return label's tracking number cannot
reach a marketplace. An API or a worker from before it leaves such rows alone, so it needs one
release. After a rollback a bought return label is not shown, and an unfinished one keeps its money
held for up to a day and is finished once this release is back. A runner that ever follows label
purchases for the worker must take this kind too.

## Tests

Run `pnpm --filter @chase-sets/fulfillment run test:watch` for the sub-second watch-mode inner loop. Run `pnpm --filter @chase-sets/fulfillment run test` before opening a PR.

## Platform-Covered Resolutions

For platform-covered resolutions (epic #5210), Fulfillment owns any buyer-to-platform
reverse shipment and its physical delivery/intake facts (`returnShipmentId`); those
facts gate the `delivered` and `facility-intake` refund triggers a remedy may choose.
The existing `ShipmentReturned` terminal state is the outbound shipment reaching
"returned" — it is **not** a reverse shipment. Ownership and the refund-trigger contract are
ratified in [ADR 0022: Platform-Covered Resolution Ownership and Contracts](../../docs/adr/0022-platform-covered-resolution-contracts.md).

## Return Shipment (reverse logistics)

The `return-shipments` slice owns a dedicated, event-sourced **Return Shipment**
aggregate for buyer-to-seller and buyer-to-platform reverse movements, kept separate from the outbound
`Shipment` on purpose: a reverse movement has its own origin, destination, label,
tracking, custody milestones, deadlines, cost payer, and exception paths, so
overloading the outbound aggregate would blur its invariants and make retries,
claims, and reconciliation unsafe. The `fulfillment.shipment.returned` state stays
exactly what it is — an outbound shipment turned back to the seller — and its tests
are unchanged.

The slice also owns a typed platform return-facility destination directory with
deterministic, policy-versioned selection and an explicit no-eligible-facility
result. The chosen facility is captured as an immutable destination snapshot on the
`requested` fact, so later directory changes never rewrite history, and facility
secrets never reach the event log or the customer read model. Customer-safe and
operator read models are projected separately, so protected facility and party
metadata cannot leak to buyers by construction. The design is recorded in
[ADR 0023: ReturnShipment Aggregate and Platform Return-Facility Directory](../../docs/adr/0023-return-shipment-aggregate.md).

Accepted ordinary support returns use the outbound shipment's immutable seller-origin and buyer-destination
snapshots to purchase one buyer-to-seller label. Fulfillment publishes the label, tracking, actual postage, and
cost-payer facts; Payments applies buyer-remorse postage to the refund, while Settlement applies seller-fault
postage to the seller wallet. Case cancellation and the ship-by deadline sweep void unused labels.
Before creation, Fulfillment validates the Support-owned case, remedy, order, and
affected-line facts against its own outbound shipment and line projection. The
complete immutable linkage is then stamped into the aggregate fact and operator
read model; a retry is idempotent only when every linked identifier agrees.
Facility intake extends the same aggregate with evidence-gated custody completion,
structured discrepancy ownership and next actions, append-only corrections, and
duplicate-scan observations. Unidentified packages use a separate Fulfillment-owned
event stream so later reconciliation can link a Return Shipment without rewriting
the original receipt evidence. Intake evidence is private, content-validated,
security-scanned, stored upright without camera or location metadata, and served
only to platform staff who hold the return intake permission, for the facility
named in the request. No facility is configured yet, and staff are not assigned to
facilities. The operational procedure is in
[Facility Return Intake](../../docs/runbooks/facility-return-intake.md).

## Open Extraction Candidates

- Returns management can be extracted later if reverse logistics becomes a large standalone workflow.
