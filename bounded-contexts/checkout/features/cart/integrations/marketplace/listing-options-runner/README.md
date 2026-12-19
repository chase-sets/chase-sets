# Checkout listing options projection runner

The opt-in `native-postgres` feature runs one leased pass of
`checkout-marketplace-listing-options-projection`: its Catalog subscription
(checkpoint `checkout-marketplace-listing-options-projection:catalog:v1`, order
11), its Marketplace subscription (`...:marketplace:v2`, order 20) and its
Ordering subscription (`...:ordering:v1`, order 21), revision 3, under the
group's one lease and in the incumbent's order. Its settings are checked
against Checkout's worker-graph contract and the group in `context.json`, and
its statements against the incumbent's text. This crate has no worker
selection, grant, bootstrap, readiness, wake, recovery, blocked-stream retry or
serving change. The group is `requiredDuringBootstrap` and resets by
truncating its two tables and its staged Product Measure parts
(`withCheckoutProductMeasurePublicationReset`); the reset, the bootstrap and
the operator's retry stay with the incumbent, on handback.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each subscribed fact becomes the statements of the incumbent
`buildCheckoutMarketplaceSellerOptionsProjectionHandlers`, with the values
node-postgres would bind, sent as text: a string as itself, a number or boolean
through `String`, undefined and null as NULL, and JSON written to a jsonb
column as `JSON.stringify` renders it. The pure plans are `marketplace_plan`,
`ordering`, `resolved` and `edit` in `src/lib.rs`.

- Catalog's Product Measure facts go through the shared runner's
  `postgres::measures` staging under this subscription's checkpoint key, as
  the incumbent's `buildProductMeasurePublicationHandlers` does, then the
  incumbent's replacement of each option's snapshot.
- A created listing with a truthy `inventoryItemId`, and a published listing
  whose row has a non-empty one, then recompute the item's supply counters
  with `recomputeCheckoutSellerOptionSupply`'s text.
- A seller availability event flips the seller's options only when its
  version-fenced latch changed exactly one row.
- The four photo edits read the listing's stored evidence, edit it as the
  incumbent's `transformListingEvidence` callbacks do (strict `===` ids, a
  member the payload omits dropped from a classified photo, a missing
  replacement appended as `null`, `String(photoId)` against the last index of
  each string id) and write it back.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound as text,
  stalls the group without writing rather than quarantining its stream. The
  incumbent's page read refuses the first itself. It applies the others, the
  object as `JSON.stringify` in its jsonb key order, which this port does not
  reproduce, so the group needs a handback to pass them.
- A stored photo that is not an object, matched by a photo edit, stalls the
  group. The incumbent spreads it into an object (a string into its
  characters). Marketplace only stores photo objects; a census should confirm
  none other is stored before wiring.
- Every throw the incumbent's handler can reach (a stream id without the
  listing prefix, a null stored photo, an `orderedPhotoIds` that is not an
  array, a Product Measure Publication the staging refuses) quarantines the
  stream, as it does.

## Evidence and cutover

`listing-options-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate databases over the same stored facts. It
compares rows, the three checkpoints, the staged parts, the application ledger
and quarantine; it covers a handback in both directions, the stalls with the
incumbent applying them on handback, and quarantines with the later members
still running. Before wiring, census the stored Catalog, Marketplace and
Ordering payloads and the stored evidence for the stalling shapes above: one
such fact stalls the whole group, all three subscriptions, until a handback.
