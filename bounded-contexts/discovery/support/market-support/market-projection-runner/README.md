# Discovery market projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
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
  checkpoint key, then assembled, digest-checked and purged on completion,
  through the shared projection runner's `measures` feature),
  and the replacement of an item's measures and its listings' snapshots;
- the Google Shopping feed row refresh (through the feed row runner, honouring
  `indexing`), the search index market signals and slug redirects;
- realtime patches, through the shared realtime outbox writer.

Every value binds as node-postgres binds it: in text format, arrays as its
`arrayString` literal, and `jsonb` placeholders as `JSON.stringify` output.

## Differences from the incumbent

- Recovery is the incumbent's `replay-only` `rebuildProjectionGroup` over all
  six subscriptions (the shared runner's `recover_group_fenced`): a lost marker
  on any member, a stale revision or an operator's rebuild starts one
  rebuilding generation. The group's reset, run once through its first member,
  clears the staged publication parts for the Catalog member's checkpoint key,
  as the incumbent's override in Discovery's `index.ts` does; every
  checkpoint, ledger and marker is cleared, and replay rounds run the members in
  manifest order until a round finds all six caught up. That round settles the
  generation once no member has a blocked stream. A blocked stream, or a
  stalling bind the incumbent applied on handback, leaves the rebuild
  unfinished.
- An operator's retry names the member by its checkpoint and retries one of
  its blocked streams, as the incumbent's retry on that subscription does.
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
- A shipping measure or graded card that arrives as text `serde_json` cannot
  parse stalls the group. The incumbent's `JSON.parse` refuses most such text
  too and stores SQL NULL, but reads lone surrogate escapes and numbers beyond
  a double that `serde_json` rejects, so the port does not guess.

## Incumbent behaviour kept as is

These are reproduced exactly so that both runners write the same rows. They
are for Product to decide on, not for this port to change:

- `marketplace.listing.created` stores `product_measure_snapshot` and
  `graded_card` as `jsonb` objects, or SQL NULL, as `listing-json-columns.ts`
  does ([#12748 Keep a new listing in public market rows when its measures arrive as text](https://github.com/chase-sets/chase-sets/issues/12748)).
  A payload value that is JSON text is parsed; an array, a scalar or text
  that is not an object is stored as SQL NULL, and a missing snapshot falls
  back to the stored measure. Rows written before the fix may still hold a
  `jsonb` string until Discovery's schema backfill converts them; the
  realtime listing patch reads both shapes, as `createDiscoveryListingPatch`
  does.

## Evidence boundary

Unit tests pin the settings, review scoring normalization and
array binds against the incumbent's output. They do not establish database
parity. The opt-in
[`market-native-runner-parity.db.test.ts`](../market-native-runner-parity.db.test.ts)
runs the native runner against the real TypeScript group. It compares every
written table (except the feed row columns stamped with the server clock),
outbox rows, heads, checkpoints, the ledger, quarantine and the distinct wake
hints. It covers every member in one pass, measures published in two parts and
read by new listings, re-resolved measures with indexing off, handback in both
directions, a digest mismatch that quarantines Catalog and halts the later
orders, and a stall the incumbent applies on handback. It also compares
recovery: one member's lost marker replaying all six against the incumbent's
`syncProjectionGroup` (rows, outbox, wake hints, checkpoints, ledger,
quarantine and generation), an operator rebuild against
`rebuildProjectionGroup`, the Catalog member's retry (still blocked, nothing
blocked, a checkpoint outside the group) against the incumbent's retry, and a
reset with a blocked stream that leaves both rebuilds unfinished. Every handled event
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

## Decode census

Every payload read that can stop a handler lives in `src/decode.rs`, and the
handlers take their payload-derived values from it. The read-only
[Discovery Market Decode Census](../../../../../.github/workflows/discovery-market-decode-census.yml)
workflow (`pnpm run ops discovery:market-decode-census`) reads each source's
subscribed facts in the group's member order, in one read-only snapshot per
context, and plans them with `examples/market_decode_census.rs` through
`decode::check`. It stages Product Measure Publication parts in memory and
assembles each completion with the shared runner's `measures::assemble`. Its
artifact holds counts by event type and class only. `stalls:<field>` are the
facts the native group would stop at where the incumbent applies them;
`poisons:`, `refused:` and `deferred` are quarantines both runners share.
An offer update with a non-string offer id is counted as a stall although it
stalls only when its offer row exists. Stops that depend on stored target rows
rather than payloads are not classified here; the feed row refresh's item
pages are read by the
[Discovery Feed Row Decode Census](../../../../../.github/workflows/discovery-feed-row-decode-census.yml).

## Before cutover

- Census stored facts for every subscription for values the port stalls on,
  listed above. These include a missing or non-string `subjectAccountId` on
  `marketplace.review.submitted` and a non-string `offerId` on offer updates.
- Census the target's item pages for the feed row runner's stall classes
  (asset order and image host). Through the listing refresh, those stall this
  whole group, not only the feed row group.
- Census stored Product Measure Publications for incomplete or invalid ones,
  which quarantine on both sides.
- Before wiring, census stored `marketplace.listing.created` payloads for a
  shipping measure or graded card sent as text that `serde_json` cannot
  parse. Each one stalls the whole group until it is resolved, where the
  incumbent stores SQL NULL and continues.
- The group writes the search index's market signal columns, which the search
  projection owns. Both must stay on one target database. The signal update
  takes the same per-item advisory lock as the search projection's live
  upsert, so neither writer loses the other's refresh, and
  `market-signals.test.ts` pins both statements to the incumbent's.
