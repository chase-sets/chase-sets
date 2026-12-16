# Discovery market projection runner

The opt-in `native-postgres` feature runs one leased pass of the
`discovery-market-projection` group (target Discovery, revision 2, lease
`projection-group:discovery.discovery-market-projection`) over all six of its
subscriptions, in manifest order: Identity (v2), Catalog (v2), Inventory (v1),
Checkout (v1), Marketplace (v3) and Ordering (v1). Each member reads its own
source endpoint and keeps its own checkpoint. A member stops the later orders
once one of its streams is blocked, as the incumbent's group runner does. This
crate has no worker selection, grant, readiness, wake or serving change.

The shared group runner owns the sessions, lease, transactions, application
ledger and quarantine. Each fact runs the incumbent's handler from
`market-support/projection.ts`, with its SQL verbatim and in the same order:

- account, supply, listing, offer, sell list, review, scoring and capacity
  rows;
- the Catalog Product Measure Publication staging from
  `measure-publication-staging.ts` (parts staged under the subscription's
  checkpoint key, then assembled, digest-checked and purged on completion),
  and the replacement of an item's measures and its listings' snapshots;
- the Google Shopping feed row refresh (through the feed row runner, honouring
  `indexing`), the search index market signals and slug redirects;
- realtime patches, through the shared realtime outbox writer.

Every value binds as node-postgres binds it: in text format, arrays as its
`arrayString` literal, and `jsonb` placeholders as `JSON.stringify` output.

## Differences from the incumbent

- There is no native recovery or reset. The incumbent's reset also clears the
  staged publication parts for this group's checkpoint key, and that stays the
  reset path.
- Stored outbox payloads hold the same JSON value and byte length, but object
  keys may be in a different order. Wake hints match apart from `emittedAt`.
- The port stalls the group without writing, rather than coercing a value as
  JavaScript would, when a value it uses as a string is not one. Examples are
  a non-string display name, slug part, topic id or patch id, and an event
  type outside the subscription. The incumbent applies the fact on handback,
  and the native runner resumes after it.
- Where the incumbent throws (a null payload read, a stream id with another
  prefix, a NULL id returned from a statement, an invalid Product Measure
  Publication or a conflicting staged part), the port quarantines the same
  stream.

## Incumbent behaviour kept as is

These are reproduced exactly so that both runners write the same rows. They
are for Product to decide on, not for this port to change:

- `marketplace.listing.created` stores `product_measure_snapshot` encoded
  twice. The snapshot's JSON text, whether from the payload or the stored
  measure, is stringified again for the `jsonb` cast, so the listing holds a
  `jsonb` string. With no snapshot it holds `jsonb` `'null'`, not SQL NULL. A
  later Catalog replacement writes an object.
- A payload snapshot's text keeps the key order of the stored fact, which is
  `jsonb` order (shorter keys first), not the order the producer wrote. The
  port depends on `serde_json`'s `preserve_order` to keep that order.
- Because that snapshot is a `jsonb` string rather than an object, a newly
  created listing is never structurally real or buyable in its realtime
  patches (they remove it), although it counts in the market summary and
  search signals. It becomes real once a Catalog replacement rewrites the
  snapshot as an object.
- A `null` graded card on that fact is stored as `jsonb` `'null'`, not SQL
  NULL.

## Evidence boundary

Unit tests pin the settings, the Product Measure Publication checks and digest
(cross-checked with the contract under Node), review scoring normalization and
array binds against the incumbent's output. They do not establish database
parity. The opt-in
[`market-native-runner-parity.db.test.ts`](../market-native-runner-parity.db.test.ts)
runs the native runner against the real TypeScript group. It compares every
written table (except the feed row columns stamped with the server clock),
outbox rows, heads, checkpoints, the ledger, quarantine and the distinct wake
hints. It covers every member in one pass, measures published in two parts and
read by new listings, re-resolved measures with indexing off, handback in both
directions, a digest mismatch that quarantines Catalog and halts the later
orders, and a stall the incumbent applies on handback. Every handled event
type is appended at least once, including published, paused and unlisted
listings, so active listings, their search signals, summaries and feed rows
are compared, along with a listing whose measure snapshot arrives in its
payload. Each type is exercised with one representative payload, not every
branch of its handler.

Use only a fresh disposable PG18 cluster. Set `DISCOVERY_MARKET_RUNNER_URL` to
a literal 127.0.0.1 nondefault port, with database and disposable superuser
owner both `market_runner_parity` and an independent 64-hex password. Set the
database comment externally to `market-runner-parity:` followed by the fresh
64-hex `DISCOVERY_MARKET_RUNNER_MARKER`. Set `DISCOVERY_MARKET_RUNNER_BINARY`
to the absolute path of the `market_projection_runner_parity` example built
with `native-postgres`. Destroy the cluster afterward. This does not prove
managed authority or live cutover.

## Before cutover

- Census stored facts for every subscription for values the port stalls on,
  listed above. These include a missing or non-string `subjectAccountId` on
  `marketplace.review.submitted` and a non-string `offerId` on offer updates.
- Census the target's item pages for the feed row runner's stall classes
  (asset order and image host). Through the listing refresh, those stall this
  whole group, not only the feed row group.
- Census stored Product Measure Publications for incomplete or invalid ones,
  which quarantine on both sides.
- The group writes the search index's market signal columns, which the search
  projection owns. Both must stay on one target database.
