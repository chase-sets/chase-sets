# Inventory Bounded Context

## Purpose

Inventory owns account-held stock, its storage structure, its ship-from location mapping, and its operational availability.

The composition and ownership boundary is ratified in [ADR 0029: My Collection Composition And Saved List Ownership](../../docs/adr/0029-my-collection-composition-and-saved-list-ownership.md).

Inventory items do not target a bare catalog item. They target a resolved product:

- `catalogItemId`
- `productId`
- normalized `selectedOptions`

If an item uses a `condition` dimension, that condition is chosen through the selected product options. Inventory does not maintain a separate account-owned condition field.

## Owns

- Inventory items tied to storage locations
- Quantities on hand
- Resolved product stock
- Acquisition cost and cost basis
- Storage locations and their ship-from location mapping
- Hold state
- Hold-collision decisions and evidence
- Permanent provider-neutral external channel sale-line records
- Per-item Channel Stock Allocation declarations for connected sales channels
- Bulk stock import workflows
- Recovered return custody, identification, disposition, and value evidence

## Does Not Own

- Public listings
- Offers
- Orders
- Shipments
- Saved Lists, Tracked Quantity, or Saved List valuation

## Ubiquitous Language

Inventory terminology is defined in [GLOSSARY.md](./GLOSSARY.md).
Automatic listing stock policy is documented in [Automatic Listing Stock](./docs/automatic-listing-stock.md).
Import product resolution is documented in [Import Product Resolution](./docs/import-product-resolution.md).
CSV import row formats and examples are documented in [Inventory CSV Import Examples](./docs/import-csv-examples.md).

## Core Aggregates and Process Managers

- Inventory Item
- Channel Stock Allocation
- Hold
- Import Batch

## Incoming Dependencies

- Identity for account references
- Catalog for canonical item identity
- Collections supplies owner-authorized immutable Saved List source snapshots; Inventory owns their review and stock intake.

## Outgoing Integration Events

- `InventoryItemCreated`
- `InventoryAvailabilityChanged`
- `InventoryHeld`
- `InventoryReleased`
- `inventory.hold-collision-recorded`
- `InventoryItemAdjusted`
- `inventory.item.offline-sale-recorded`
- `inventory.external-channel-sale.recorded`
- `inventory.external-channel-sale.cancelled`
- `inventory.channel-stock-allocation.set`
- `inventory.recovered-item.authenticity-review-required.v1`
- `inventory.recovered-item.sellable.v1`
- `inventory.recovered-item.transferred.v1`
- `inventory.recovered-item.disposed.v1`
- `inventory.recovered-item.value-reported.v1`

## Invariants

1. Inventory is private account state.
2. Every inventory item belongs to exactly one owner account.
3. Every inventory item belongs to exactly one resolved product and one storage location.
4. Every storage location maps to exactly one ship-from location.
5. Inventory availability must be derived from total quantity minus active holds.
6. A listing can only be created from inventory that is available for sale.
7. Reserved stock must preserve the ship-from location derived from its storage location so downstream shipping prices can use a single shipment origin.
8. Platform import rows must resolve to Catalog-owned Product identity before they create inventory or draft listings.
9. Facility intake creates quarantined recovered stock, never ordinary available stock.
10. A recovered item can become sellable only after identity, inspection, explicit disposition authority, and every policy-required authenticity review are complete.
11. Stock reductions that collide with active holds protect order commitments by default; only an explicit manager-or-owner Honor Offline decision may release affected order reservations.

## Inventory Adjustments

`inventory.item.adjusted` retains its required free-text `reason` and may also carry a typed `reasonCode` plus an optional `note`. Legacy writers that provide only `reason` remain valid. Ledger reads classify a legacy adjusted row with no stored code as `correction`; no other ledger kind receives that fallback.

The producer registry is closed and owned here:

- Operator adjustments choose `damaged`, `lost`, `found`, or `correction`.
- Honor Offline reductions use `sold-offline`.
- External Channel Sale reductions use the producer-only `sold-external-channel`.
- Cards counted in together, listing-stock top-ups and positive additive imports use `intake`.
- Replace imports and negative additive imports use `correction`.
- Restocked return decisions use the producer-only `return-restocked` and name the order and reservation the stock came from.
- Inventory seed corrections use `correction`.

The separate Restock Decision Outcome `written-off` records the seller's decision without changing quantity, so it emits no inventory adjustment.

Caller-facing adjustment APIs and MCP tools cannot choose a producer-only reason, nor give `return-restocked` as the free-text reason. Earlier releases let a seller do so; those entries have a null `sourceRef`, and a Restock Decision passes over them.

## Receipt Lots

Item creation and positive adjustments record one immutable `receipt` on the stock event. Its event ID identifies the lot. Item detail returns `receiptHistory`; entries not superseded by a later `correctsEntryId` are current. Legacy events without receipts are not recosted. Reductions never create lots.

On item creation or a positive adjustment, omit `receiptCost` for unknown cost or supply one of:

- `{"kind":"actual","totalAmount":"10.00","currencyCode":"USD"}` for a signed purchase total (`estimated` also accepts a total). Allocation runs cover the original quantity in order; the first units absorb any signed remainder.
- `{"kind":"market-rate-v2","marketUnitAmount":"1.50"}` for an opt-in USD estimate using the seller's unit market value. Round 75% to cents, then subtract 30 cents per unit, including below zero. Override `rateBps` or `deductionCents` to change the rule.

The existing per-unit acquisition amount and currency on creation and frozen import rows remain actual costs. Creation accepts them with a `receiptCost` only when they equal what its dearest copy cost. Adding inventory never changes the item's original acquisition fields.

Cards counted in together can share one cost: a purchase total, or a rate of each card's market value. `intake-cost.ts` turns it into one receipt cost per line, in the terms above. A total is shared by market value when every line has one, and otherwise evenly between all copies; the shares add up to it to the cent. When market values cannot be read, a total is shared evenly and the preview of a rate fails. A card without a market value gets an `unknown` cost from a rate, never zero. A deduction larger than a card's share makes its estimate zero, never negative. A new item's acquisition fields hold what its dearest copy cost, so repricing floors and the inventory list count a total or an estimate like a cost per copy. When that is zero they stay empty, so a policy's fallback floor applies. The market values come with the request, from the cost preview the seller was shown, so a price that moves in between changes nothing.

To replace a cost, post an adjustment with `quantityDelta: 0`, `reasonCode: "correction"`, a reason, the current `correctsEntryId` and a new `receiptCost`. This appends only a cost correction, not stock. Use the same `Inventory-Mutation-Attempt` header when retrying the same request.

## Offline Sales

`inventory.item.offline-sale-recorded` preserves the applied quantity, optional per-unit sale price, Inventory-owned channel, Storage Location, per-unit Acquisition Cost snapshot, and server-recorded time. The companion `inventory.item.adjusted` event remains the only quantity truth.

## External Channel Sales

Inventory records each provider-neutral external order-line key once in a permanent one-event stream. Notification and polling delivery replay the same immutable result. The sale record and any applied `inventory.item.adjusted` decrement commit atomically; active order holds are always protected and any refused quantity is preserved as a stable shortfall reference. When the caller knows which Listing the channel sold from, the decrement names it in `channelSale`, so Marketplace can take the applied units off that Listing's quantity. The Listing is no part of the sale's identity: a retry may name another, or none, and gets the same result.

When the channel cancels the whole order, Channels tells Inventory, which records `inventory.external-channel-sale.cancelled` once per sale in a stream of its own: the sale's stream keeps its single event. The event names the Listing and the stock change, so Marketplace can give the units back to that Listing's quantity. A sale that was never recorded, took nothing out of stock or named no Listing gets no such event. Stock never changes: the seller decides whether the units are there.

## Recovered Returns

Inventory consumes Fulfillment's facility-intake fact and creates one deterministic, event-sourced Recovered Item per Return Shipment. Inventory owns the custody audit, duplicate correction and merge workflow, legal-owner and disposition authority evidence, operator queue, terminal disposition, and separate gross recovery and disposition-cost facts. Settlement owns the financial attribution of those value facts. The ownership and policy boundary is ratified in [ADR 0024: Recovered Return Inventory And Protection Recovery](../../docs/adr/0024-recovered-return-inventory-and-value.md).

## Tests

Run `pnpm --filter @chase-sets/inventory run test:watch` for the sub-second watch-mode inner loop. Run `pnpm --filter @chase-sets/inventory run test` before opening a PR.

## Open Extraction Candidates

- Warehouse topology and location-based fulfillment orchestration can be extracted later if multi-location fulfillment becomes materially more complex.
