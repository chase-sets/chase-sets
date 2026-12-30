# Fulfillment Domain Glossary

This glossary defines the canonical terminology for the Fulfillment bounded context.

## Channel Fulfillment Record

A **Channel Fulfillment Record** is a seller-private packing obligation for a sale already recorded by Inventory. Its identity is the connection, provider and external order reference. It commits the accepted line and destination facts, each sale location's ship-from snapshot and the package plan once. An order Channels reports in parts makes a record only from its complete, verified set of parts. A missing origin or measurement requires attention, not a guessed value.

It is neither a Shipment nor a buyer Order. It grants no payment, inventory, settlement or review effect. A conflicting tenant or seller permanently quarantines its postage authority.

## Channel Pick List

A **Channel Pick List** groups the exact products needed for a selection of ready Channel Fulfillment Records. The Storage Location's ship-from code orders locations and its seller-assigned name labels the shelf or bin. Within a location, rows are sorted by set and collector number, or by name if the picker last chose that. The stable Storage Location ID, never a label or an address, determines access and grouping. An allocation identifies a package within one record, not by package ID alone. A refused sale quantity is already short, even before the picker reports missing units.

## Channel Package

A **Channel Package** is the seller's physical package for one or more Channel Fulfillment Records sharing a destination. Packing, the packing slip, the bought label and dispatch belong to the package, while each member record retains its own external reference and shipment write-back history.

## Unshipped Orders

**Unshipped Orders** are counts of what a seller still has to ship: each channel's orders that the channel shows as not shipped and that were not marked shipped here, and Shipments of Chase Sets orders that have not left. An operator sees them before closing the account. Orders that cannot be counted are never shown as none.

## Corrected Ship-To Address

A **Corrected Ship-To Address** is where a seller says a channel order really ships, kept beside the marketplace's address and never in place of it. It exists only for an order whose address Chase Sets holds from the seller's own read and whose label is bought here, and only until that label is bought: a label that is bought, being bought or not yet known keeps the address it was reviewed with.

Notes:

- The marketplace's address is the original. It is read again each time and is never changed or copied; the correction keeps a hash of the address it corrects.
- A correction applies only while the marketplace still gives the address that was corrected. When the marketplace gives another one, the order gets no label until the seller chooses the marketplace's new address or keeps their own. When the address it gives is the corrected address itself, nothing is left to choose and the order ships to it.
- Saving, changing or taking back a correction voids any review that held the order, and an order whose address no longer matches the others leaves their combined package.
- Each change records who made it, when and which parts changed. The address itself is never put in an event.
- A change names the marketplace address the seller was shown. One made while the marketplace gives another is refused, so a seller corrects, keeps or chooses only against an address they have seen.
- A correction is kept no longer than the marketplace's own read of the address it stands beside: its row is deleted 90 days after Chase Sets received the latest read of that address, or once the seller's account is closed. It is shown only beside that address.
- The record of a change outlives the row. An order whose last recorded change gave an address that is no longer kept gets no label until the seller enters it again or chooses the marketplace's address: the marketplace's address is never used in place of the one the seller last chose.

## Another Label

**Another Label** is one more label a seller buys for a channel order whose label is already bought here: a replacement for it (lost or damaged) or a label for a second box. It is a purchase of its own and never a retry of the first. The seller asks for it from the bought label, says why, sees its price on a review of its own and confirms that review.

Notes:

- It is offered only for an order that is not marked shipped, whose bought labels each hold that order alone, and while no purchase or void for the order is unsettled. A replacement needs exactly one standing label, which it names.
- A confirmed purchase that never started is bought only while its price is at most 15 minutes old, and only when the seller asks again: its page never continues by itself. Until it starts the seller can drop it. Dropping it and starting it take the same claim, so only one of them happens. An older one is not bought: the seller sees the price again on a new review, and the worker closes it. Either way nothing was charged, and the label it would have replaced can ship again.
- It goes to the order's address. An address cannot be corrected while a label stands, so a wrong address is fixed by voiding the label and buying a first label again.
- The confirmed intent identifies the purchase. It names why the label is bought and the labels the order had when it was reviewed, and its purchase holds a label target made from those labels. The same confirmation sent again returns the same label, of every confirmation made from the same labels one buys, and one made from labels that have changed since buys nothing and gets a new review.
- Every purchase, a first label or another, reads the labels of every order in its package again once it is claimed and fenced, before the carrier is asked. It buys only if what stands is what its review saw: a first label when no other label of those orders is held or stands, another label when the labels are the ones it names and no void was asked for. Otherwise it closes without buying.
- Another label ships as a Channel Package of its own. The order's first label keeps the package the order names. Each package sends its own tracking number to the sales channel when it is marked shipped. The order is marked shipped once, and at most one shipped message goes to the buyer.
- A label is replaced from the moment a purchase that names it is recorded, until that purchase closes without buying or its label is given up. A replaced label does not ship, so its tracking number is never sent, and its batch's label sheet leaves it out. Marking a label shipped and buying its replacement take turns on the label's ledger row: a replacement is not bought for a label already marked shipped. The replaced label stays bought until the seller voids it. A void is always a separate action on one label.
- A second box is bought without knowing which cards are in it. Its label buys no insurance, its packing slip lists no cards, and its price is for the whole order's weight unless the seller weighs the box.
- An eBay order is not offered a second box. What eBay is sent for a shipped order names every line of it, and a second number sent that way takes the place of the first. With replacements only, exactly one label of an eBay order can be marked shipped, so one number is ever sent.
- Each label is one purchase in the postage ledger, so its charge, its refund and the order's postage cost count it once.

## Channel Return Label

A **Channel Return Label** is a label a seller buys for a channel order that left, so its buyer can send it back. It is a purchase of its own, never a retry of the order's label and never one of the order's packages. A return of a Chase Sets order is a Return Shipment instead.

Notes:

- It is offered once the order is marked shipped here. In test mode, where nothing ships, an order with a bought test label is enough.
- It goes from the buyer's address, which the seller enters, to the storage location the order shipped from, at its address now. The marketplaces give no address once an order left. The entered address goes to the postage provider and is not kept: the purchase holds a hash of it.
- It is a tracked USPS Ground Advantage parcel of the order's planned size and weight, without insurance or signature. The seller pays for it from their wallet and gives it to the buyer.
- The seller confirms one reviewed price. The same confirmation sent again is the same purchase, and of several confirmations made while the order had the same return labels one buys. A purchase starts within 15 minutes of its confirmation or never.
- An order has one standing return label. Another can be bought once the first is given back. A label the carrier did not refund still stands.
- A purchase that stopped is checked, never bought again as a new one: a check looks at the one shipment the purchase made, and buys that same shipment only if it was never sold.
- Its tracking number is shown to the seller and never sent to a marketplace.
- What it cost is part of the order's postage when the order's own label was bought here too.

## Channel Shipping Preferences

**Channel Shipping Preferences** are one seller account's choice of how its channel orders are packed and sent: the most cards in a letter, what an envelope and a parcel's packing weigh, and the service for expedited orders. Until a seller saves their own, the active postage policy decides. They never change a carrier or value rule: a package too thick, heavy or valuable for a letter ships as a parcel. A postage review pins the preferences it used, and a confirmed batch keeps them whatever is saved later.

## Service Choice

A **Service Choice** is the USPS service a seller picks for one Channel Package in its postage review, from those its size, value and the buyer's shipping choice allow. It belongs to that review and its purchase, not to later packages.

## Shipment

A **Shipment** is the physical delivery workflow that fulfills an order.

Notes:

- Shipments are owned by Fulfillment.
- Shipment tracking is not owned by Ordering or Payments.

## Shipment Group

A **Shipment Group** is the planned Fulfillment-owned physical execution of the two members of an Order Group, admitted by the anchor Shipment aggregate before packing.

- Its `ShipmentGroupId` uses `shg_`, distinct from Ordering's `ogr_` linkage and each `shp_` member Shipment. The admission contract's `groupId` is the Order Group ID, not the Shipment Group ID.
- Admission is `available`, `reserved`, `committed`, or `released`; physical grouping requires committed admission. Durable facts, not a projection or expiring lease, drive recovery.
- Combined dispatch uses one actual label and ledger lineage with tracking visible on both members. Seller-elected separate dispatch retains the two-Order linkage and committed admission, with one lineage per actual label and the extra cost borne by the seller.
- Combined execution requires both members' current destinations to match; otherwise it is held (`destination-mismatch`) until they match, the seller elects separate dispatch, or a member is cancelled.
- This is a planned contract, not shipped grouping or a multi-location split-shipment capability. [ADR 0032](../../docs/adr/0032-order-groups-and-shipment-groups.md) records the decisions.

## Package

A **Package** is the packed unit prepared for carrier handoff within a shipment workflow.

## Packing

**Packing** is the seller-facing package assembly workflow after a shipment is ready and before the package is recorded as packed.

Notes:

- Packing is owned by Fulfillment.
- Starting Packing closes buyer self-service purchase cancellation because seller work has begun.
- Packing completion records package count and moves the shipment to label readiness.

## Fulfillment Mutation Attempt

A **Fulfillment Mutation Attempt** is Fulfillment's private, permanent, one-event receipt for one non-provider seller command. It is keyed by the immutable subject-kind and subject-id pair, currently a Shipment, Return Shipment, or Channel Fulfillment Record. It is separate from the subject aggregate and from a Postage Operation. The receipt closes as `succeeded`, `unchanged`, or `failed-safe`; exact replay reads it without appending another subject fact.

## Postage Operation

A **Postage Operation** is Fulfillment's durable provider-command receipt for a Shipment, Return Shipment, or Channel Fulfillment Record across reservation, committed invocation, ambiguity, provider success, and local subject-effect finalization.

Notes:

- `ambiguous` means provider invocation may have occurred and no reissue is authorized. The reconciliation job asks the provider for a Shipment purchase's label by the operation's key: it attaches one it finds, and closes the operation when there is still none 30 minutes later. It asks how the refund of a `void-label` or `orphan-label-void` stands before it requests one, and closes one whose postage account has not been the configured one for 48 hours.
- `orphan-label-void` gives back a label bought for a Shipment that takes no label any more, because it was cancelled or already has another one, and a label the provider sold without the insurance the purchase asked for. The label never becomes a Shipment fact, so the seller is not charged for it and its refund changes only the operation. It closes as `failed-safe` when the provider refuses the refund, when the postage account that bought the label has not been the configured one for 48 hours, and when the Shipment uses the label after all. A TCGplayer or eBay order's label sold that way gets an ordinary `void-label` instead, and its seller's hold goes back with the purchase's closing.
- `failed-safe` means the operation no longer holds its label target, so a new one may start. A purchase closed this way bought nothing, or its label was voided since.
- `confirming` is a client read-only state while a keyed owner receipt is absent or unavailable.
- `effect-applied` means the matching subject fact is authoritative; it is the only provider-operation success state exposed by recovery.
- The labels support asks for on a Return Shipment have a ledger of their own. A purchase whose answer was lost stays open for 30 minutes after it was started while its label is looked for. One that another postage account started, or that names a label nobody can look up, stays open for 48 hours and then closes as `failed`, and the Return Shipment records `label-purchase-unconfirmed` for support to check. The ledger's `orphan-label-void` gives back a label found for a return that closed without it or already has another one. The purchase stays `succeeded`, because the label was bought. The void is asked about once a day until the provider decides, and a refused refund is recorded on the Return Shipment as `unused-label-refund-refused`. When another postage account is configured and the one that bought the label has not touched the void for 48 hours, the void closes unasked and the Return Shipment records `unused-label-account-changed`. A Return Shipment that has a label of its own, in use or voided, records none of these reasons. The row keeps the reason, and the job also logs one that has to be checked in another account.

## Package Plan

A **Package Plan** is the immutable package, mailpiece class, dimensions, weight, and measurement-version snapshot committed by Ordering and executed by Fulfillment.

Notes:

- Fulfillment stores the Package Plan on the shipment.
- USPS label purchase defaults to the planned parcel package.
- Operator-supplied package dimensions are an override path, not the normal fulfillment path.
- Fulfillment enforces postage-policy outputs already committed to the Package Plan, including signature delivery confirmation, carrier insurance, and Shipping Evidence Tier. It does not resolve the current active Postage Policy.

## Letter Mailpiece

A **Letter Mailpiece** is a non-parcel shipment path for low-risk orders the Postage Policy finds letter eligible.

Notes:

- Ordering determines letter eligibility.
- Fulfillment records letter preparation honestly instead of forcing letter shipments through parcel-label purchase.

## Shipping Evidence Tier

A **Shipping Evidence Tier** is the Ordering-evaluated delivery-evidence level that Fulfillment records when buying postage labels.

Notes:

- Fulfillment consumes the committed tier from the Package Plan.
- Label purchase operations record signature and insurance facts with the tier for later dispute-evidence assembly.
- Fulfillment does not recalculate the tier from the current active Postage Policy.

## Packing Slip

A **Packing Slip** is a seller-facing shipment document that lists what should be included in a package.

Notes:

- Packing Slips are owned by Fulfillment.
- Packing Slips do not include prices or payment details.
- A channel order's Packing Slip names each card's set, number, condition, printing and language when they are known, and never its Storage Location or SKU.
- A **Letter Packing Slip** is formatted for standard 8.5x11 paper workflows.
- A **Thermal 4x6 Packing Slip** is formatted for thermal-label printer workflows.

## Tracking Identifier

A **Tracking Identifier** is the carrier-issued or carrier-linked reference used to monitor shipment progress.

## Shipping Method

A **Shipping Method** is the selected fulfillment service level or delivery path for a shipment.

## Fulfillment Exception

A **Fulfillment Exception** is a delivery problem or operational issue that requires downstream handling.

Examples:

- Lost in transit
- Damaged package
- Return to sender

## Cancellation Cutoff

A **Cancellation Cutoff** is the Fulfillment-owned shipment state boundary that closes buyer self-service purchase cancellation.

Notes:

- The window is open while the shipment is awaiting package preparation.
- The window closes when packing starts.
- After the cutoff, buyer cancellation requests use Support instead of direct cancellation.

## Cancellation Conflict

A **Cancellation Conflict** is a cancellation signal that arrives after packing has started. Fulfillment records
the signal as a fact and as one entry in the Shipment's keyed conflict set, retaining its kind, origin, and
originating reason. Sellers resolve pre-dispatch order-cancelled conflicts by voiding an attached label when
needed and then cancelling the Shipment; post-dispatch and fraud-origin conflicts remain visible for Support.

## Return Shipment

A **Return Shipment** is the buyer-to-platform reverse movement that routes an item from a buyer directly to a platform-controlled facility when a support resolution requires platform custody, inspection, or recovery.

Notes:

- A Return Shipment is a distinct aggregate with its own identity, origin, destination, label, tracking, custody milestones, deadlines, exceptions, and cost payer.
- Its immutable source linkage names the authorizing Support Request and remedy, the order and outbound Shipment, and every affected order line traveling in the return.
- Fulfillment validates Support-owned case/remedy facts against Fulfillment-owned shipment/line facts before creating the aggregate; cross-case, cross-order, and unrelated-line combinations are rejected.
- It is not the outbound Shipment's terminal `returned` state. Overloading the outbound Shipment would blur its invariants.
- Creation is idempotent by remedy and return directive; reusing a stream for a different remedy or directive is rejected.
- `Delivered` (the carrier handed the parcel to the facility address) and `Received` (the facility acknowledged intake) remain separate facts.

## Return Destination Directory

A **Return Destination Directory** is the Fulfillment-owned, typed and validated configuration of active platform return facilities a Return Shipment can be routed to.

Notes:

- Selection is deterministic and policy-versioned, with an explicit no-eligible-facility result.
- Operational contact and internal routing metadata are restricted to authorized consumers and never placed on broadly consumed contracts.
- Reverse logistics is generic Fulfillment behavior; the directory does not move ownership into Authenticity.

## Return Destination Snapshot

A **Return Destination Snapshot** is the immutable, label-safe destination captured onto a Return Shipment when a facility is selected.

Notes:

- It carries the postal address needed to create a label plus display-safe copy and the facility id and configuration version for audit.
- It excludes facility secrets, so later directory configuration changes never rewrite history.

## Facility Intake

**Facility Intake** is the platform-facility workflow that acknowledges receipt of a Return Shipment, distinct from carrier delivery.

Notes:

- Intake establishes platform custody; carrier `Delivered` alone does not.
- Completion requires the facility, station, operator, receipt timestamp, package and seal condition, custody identifier, private evidence, and at least one expected or discrepancy state.
- When the package was received, when a photo was uploaded, and when the intake was completed are separate times. Photos may be uploaded any time up to completion, also when the package arrived much earlier.
- Duplicate and racing scans preserve one completion and return the accepted custody result.
- A correction never replaces prior evidence; it appends a reasoned, permissioned fact.

## Return Intake Discrepancy

A **Return Intake Discrepancy** is a structured facility observation that the package is missing, extra, substituted, damaged, empty, or unreadable instead of matching expected contents.

Notes:

- Every state, including expected contents, records an owner and next action.
- Any discrepancy requires evidence and routes the package to quarantine or manual review.

## Unidentified Return Package

An **Unidentified Return Package** is a package physically received by a platform facility that cannot yet be resolved to exactly one expected Return Shipment.

Notes:

- It receives its own custody identifier and immutable receipt evidence.
- Later reconciliation links it to a Return Shipment without rewriting the original package history.

## Seller Shipping Setup

**Seller Shipping Setup** records one current origin address and label preference for an authenticated Account or a trusted anonymous Sell List. Local acceptance is not carrier verification. Changes create a new owned Ship-From Location identity; address-book IDs are not location authority.

## Platform-Enabled Shipping Support

**Platform-Enabled Shipping Support** is the audited record of whether each existing label preference is enabled or revoked for a seller shipping owner. It starts with both `prepaid-label` and `seller-label-later` enabled, in one of two ways:

1. By the system, in the same transaction that saves an Account's Seller Shipping Setup, when Identity's last word on the Account is `active`. An Account that saved its setup earlier gets it when it next reads that setup or Checkout resolves its origin. The record names `usr_fulfillment_system` as the actor.
2. By a platform admin, always with a reason, from the Shipping card on the Account's admin page. The record names that admin.

Only a platform admin revokes a preference or enables it again. Saves, reads, seed, boot and replay never undo a revocation, and suspending an Account does not change its support. An anonymous Sell List's setup, and a setup of an Account that is suspended, closed or not known yet, never turns it on. Missing support blocks readiness. Readiness requires both current accepted setup and enabled support, not merely an address or a provider-success promise. Postage spending limits do not depend on it.

## Ship-From Location

A **Ship-From Location** is the Fulfillment-owned identity of the current accepted Seller Shipping Setup origin. It is scoped to the Account or anonymous Sell List and used with the current label preference and source revision. Multi-location assignment, carrier rates, labels and shipment execution remain planned.

## Planned Multi-Location Fulfillment

These planned terms pre-register upcoming multi-location fulfillment language. They are not shipped behavior until Fulfillment adds the corresponding assignment, packing, handoff, and shipment execution facts.

### Fulfillment Location

A **Fulfillment Location** is the planned place from which Fulfillment work can be executed.

### Fulfillment Network

A **Fulfillment Network** is the planned set of Fulfillment Locations available to an Account or Store.

### Fulfillment Route

A **Fulfillment Route** is the planned delivery or handoff path selected for a Shipment.

### Fulfillment Assignment

A **Fulfillment Assignment** is the planned decision assigning shipment work to a Fulfillment Location.

### Origin Selection

**Origin Selection** is the planned decision process that chooses a Ship-From Location.

### Split Shipment

A **Split Shipment** is the planned fulfillment outcome where one order requires more than one Shipment.

### Pickup

A **Pickup** is the planned Fulfillment handoff workflow where an order or shipment is collected without parcel delivery.

### Intake

**Intake** is the planned Fulfillment workflow that receives stock, returns, transfers, or authenticity-sensitive items for handling.

### Transfer Shipment

A **Transfer Shipment** is the planned shipment that moves stock between operational locations.

### Packing Station

A **Packing Station** is the planned workspace where Packing work is performed.

### Handoff Scan

A **Handoff Scan** is the planned recorded scan that confirms transfer to a carrier, pickup point, or internal location.

### Location Service Area

A **Location Service Area** is the planned geographic or channel scope a Fulfillment Location can serve.
