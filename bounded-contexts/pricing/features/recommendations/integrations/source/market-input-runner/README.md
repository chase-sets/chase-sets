# Pricing market input projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-market-input-projection` (source Marketplace, target Pricing,
subscription `pricing.market-input-projection` version 2, revision 1,
checkpoint `pricing-market-input-projection:marketplace:v2`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Pricing's worker-graph contract and `context.json` (whose
manifest subscription the worker builds), and its statements against the
incumbent's templates and values arrays in `source-projection.ts`. This crate
has no worker selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Marketplace fact becomes the one statement of the
incumbent `buildPricingMarketplaceInputProjectionHandlers`, sent as its
template text:

- A listing created upserts a draft listing input from the payload's listing,
  with `sealed-wrapper` for the wrapped Form option in the product id, otherwise
  `data.gradedCard ? "graded" : "raw"` under JavaScript truthiness. The fact's
  recorded time is its creation and update time.
- Price, quantity cap, published, paused, removed after reports, removed by an
  operator and withdrawn update the stream's listing. A pause binds
  `data.reason ?? "seller"`; publishing clears it. A removed listing is paused
  too, with no pause reason, whatever reason its fact carries.
- An offer submitted or accepted upserts the payload's offer; an offer
  repriced updates the stream's offer; paused, resumed and withdrawn set the
  payload's offer to paused, submitted or withdrawn.

Every statement writes only when the fact's stream version is newer than the
row's `last_stream_version`, so an older fact (including one on another
stream for the same id) changes nothing. Every bind is what node-postgres
sends: SQL NULL for null or undefined (the incumbent's `?? null`), a string as
itself, and a number or boolean as its `JSON.stringify` text. A stream id
outside `marketplace.listing-` or `marketplace.offer-`, where a handler reads
it, throws in the incumbent before any member is bound and quarantines the
stream, as do PostgreSQL's rejections (a missing column, an amount that is not
a number or exceeds `numeric(12, 2)`, a negative cap, a zero offer quantity, a
time PostgreSQL cannot parse). The plan is `plan` in `src/lib.rs`; the write
runs in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. The version
guards make a replay over the kept rows change nothing. Outside this projection, only
Pricing's synthetic browser seed for pricing health
(`pricing-health-browser-seed.ts`) inserts listing inputs directly.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one. `gradedCard` is only tested for truthiness, so any value is accepted
  there.

## Evidence and cutover

`pricing-market-input-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored Marketplace facts. It compares every column of both tables
(amounts and times as the server renders them), the checkpoint, the ledger and
quarantine through listing repricing with a number amount, a text cap,
publishing, pauses with and without a reason, listings removed after reports and
by an operator, a graded listing withdrawn, an
update before creation, an amount the column rounds, an older creation on
another stream, an offer repriced, paused, resumed and accepted, an offer
accepted without a submission, a status for a missing offer and one naming
another stream's offer, the type filter, handback in both directions, replay
in place, operator rebuild, throws (foreign streams) and six rejections with
their retries, and a replay that stops on blocked streams. The group is
required during bootstrap, so its cutover needs the runbook's readiness
fingerprint, bootstrap ordering and handback rehearsal like any other group.
