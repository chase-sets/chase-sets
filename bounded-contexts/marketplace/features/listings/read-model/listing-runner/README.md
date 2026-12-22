# Marketplace listing projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of `marketplace-listing-projection`:
its Catalog subscription (checkpoint `marketplace-listing-projection:catalog:v1`,
order 21) and its Marketplace subscription (`...:marketplace:v2`, order 22),
under the group's one lease and in that order. Its settings are checked against
Marketplace's worker-graph contract and the group in `context.json`, and its
statements against the incumbent's text. This crate has no worker selection,
grant, bootstrap, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each subscribed fact becomes the statements of the incumbent
`buildMarketplaceListingProjectionHandlers`, with the values node-postgres
would bind, sent as text: a string as itself, a number or boolean through
`String`, undefined and null as NULL, and JSON written to a jsonb column as
`JSON.stringify` renders it. The pure plans are `marketplace` and `resolved`
in `src/lib.rs` and `edit` in `src/photos.rs`.

- Catalog's Product Measure facts go through the shared runner's
  `postgres::measures` staging under this subscription's checkpoint key, as the
  incumbent's `buildProductMeasurePublicationHandlers` does, then replace the
  snapshot of each listing of the item.
- A created listing is written when the fact's stream version is ahead of the
  page's, and its page is patched either way. A price is fenced the same way: a
  stale one writes and patches nothing.
- The four photo edits read the page's stored photos, edit them as the
  incumbent's `transformListingPhotos` callbacks do (strict `===` ids, a member
  the payload omits dropped from a classified photo, a missing replacement
  appended as `null`, `String(photoId)` against the last index of each string
  id) and write them back.
- Every listing change records the seller's realtime patch: the page read back
  with all of its columns, the numeric amounts as the text node-postgres
  returns. A test compares the named columns with the page's schema.
- An Offers change that moves the seller's Offers away or back records the
  patches of the account's submitted offers and their sellers' Matches, 100
  offers at a time, in the same transaction. The offer runner owns those reads
  and patches (`emit_buyer_offers`), recorded under
  `marketplace-offer-projection` with the `-away` key suffix, as the incumbent
  records them.

## Differences from the incumbent

- Recovery is the incumbent's `truncate-owned-tables` `rebuildProjectionGroup`
  over both subscriptions (the shared runner's `recover_group_fenced`): the
  Catalog member's reset clears its staged Product Measure parts and then
  truncates the three tables, as Marketplace's composition root does. A blocked
  stream, or a stalling bind the incumbent applied on handback, leaves the
  rebuild unfinished. A table outside the three holding a foreign key into them
  refuses the reset, where the incumbent truncates it too; none exists today.
- An operator's retry names the member by its checkpoint and retries one of its
  blocked streams, as the incumbent's retry on that subscription does.
- A payload that is not an object, or an array or object member bound directly,
  stalls the group without writing rather than quarantining its stream. The
  incumbent applies the first where the handler reads no payload (`published`)
  and otherwise throws or binds NULL. It applies the others, the object as
  `JSON.stringify` in its jsonb key order, which this port does not reproduce,
  so the group needs a handback to pass them.
- A stored photo that is not an object, matched by a photo edit, stalls the
  group. The incumbent spreads it into an object (a string into its
  characters).
- Every throw the incumbent's handler can reach (a change to a listing with no
  page, missing purchase limits, an `orderedPhotoIds` that is not an array, a
  null stored photo, an offer whose stored options hold a null, a Product
  Measure Publication the staging refuses) quarantines the stream, as it does,
  and its writes roll back with it.

## Evidence and cutover

`listing-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on separate schemas of one disposable database over the same stored
facts and the same seeded offers. It compares every column of the three tables,
the staged measure parts, every outbox row, topic and head, both checkpoints,
the application ledger and quarantine. It covers each subscribed event type,
offers going away and coming back over more than one page of offers, a handback
in both directions, the stalls with the incumbent applying them on handback,
and each member's quarantines, with a blocked Catalog stream holding
Marketplace at its checkpoint on both sides. It also compares recovery: one
member's lost marker, an operator rebuild, member retries (still blocked,
resolved, nothing blocked, a checkpoint outside the group) and a reset with
blocked streams that leaves both rebuilds unfinished.

Before wiring, census the stored Catalog and Marketplace payloads and the
stored photos for the stalling shapes above: one such fact stalls the whole
group, both subscriptions, until a handback. Sellers' listing pages, checkout's
availability and other projections read these tables, so a stall or a
truncating rebuild shows them stale or empty until it finishes.
