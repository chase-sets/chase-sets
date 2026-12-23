# Pricing market price estimate projection and closer runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-market-price-estimate-projection` (source and target Pricing,
subscription `pricing.pricing-market-price-estimate-projection` version 1,
revision 1, checkpoint `pricing-market-price-estimate-projection:pricing:v1`,
streams under `pricing.`), its leased recovery and the operator's
blocked-stream retry. Its settings are checked against Pricing's worker-graph
contract, `context.json` and the market estimates runtime's handler set, and
its statement against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `pricing.market-price.estimated` fact becomes the one
upsert of the incumbent `buildPricingMarketEstimateProjectionHandlers` with
the values node-postgres would bind, sent as text: a string as itself, a
number or boolean through `String`, undefined and null as NULL. The estimate
version binds `String(Number(data.estimateVersion))`, as JavaScript converts
it (radix prefixes, `Infinity`, `NaN` and arrays included); the band members
bind NULL when the band or member is undefined or null. A null or missing
`window` or `inputs` makes the incumbent's member read throw, which
quarantines the stream, before any bind. PostgreSQL's rejections (a version
it cannot read as bigint, NULL times, an amount past numeric(12,2), an
unknown confidence, a fractional count) quarantine the stream on both sides.
The plan is `plan` in `src/lib.rs`; the write runs in `src/postgres.rs`, and
`src/js.rs` holds the JavaScript number conversions.

Pricing declares no projection group for this subscription, so the runtime
builds a local one: no owned tables and no reset strategy. Its reset clears
nothing and its rebuild settles the generation, as a replay-only group's
does, and this port recovers it that way. The upsert only replaces an older
estimate version, so a replay in order converges over the kept rows.

## The market estimates closer

`postgres::run_market_estimates` is one leased pass of the scheduled job
`pricing.market-estimates-closer` on the shared runner's `postgres::job`. It
takes the incumbent worker's lease `job:pricing.market-estimates-closer` and
claims the job's row in `platform_scheduled_runners`, so one of the two workers
runs it for each interval. A pass reads the policy `pricing.market-estimate`
once, lists up to 500 products after the stored cursor that have a recent sale,
a current signal or a fresh estimate, and gives each a transaction of its own:

1. It reads the product's comparable sales and signals and blends them as
   `calculateBlendedMarketValueEstimate` does.
2. Below a gate, it ends the stored estimate's freshness, unless the estimate
   moved since it was read.
3. Otherwise it appends `pricing.market-price.estimated` as
   `decideMarketPriceEstimate` does, or nothing when the day's newest estimate
   says the same.
4. The last product of the pass moves the cursor: past itself when the page was
   full, and back to the beginning when it was not.

It differs from the incumbent in these ways:

- It reads its policy from the table at each pass. The incumbent's resolver may
  serve one it read up to a second ago, or its last one when the read fails.
- It reads only the newest event of a product's stream, which holds the whole
  state the incumbent folds. An event of another type ends the pass. One without
  its window, inputs or time counts as changed, and the pass publishes over it,
  where the incumbent throws. Neither side writes one.
- A power is computed by the host's C library, and by Node for the incumbent.
  The two differ in the last bits for some inputs. Prices are rounded to cents,
  so this shows only where a blend falls on half a cent.
- Neither side orders a product's sales when it reads them. Weights are summed
  in that order, so the same last bits can differ between any two passes.
- A pass has 60 seconds and starts no product after 30. It then keeps the cursor
  at the last one it finished, and the next interval goes on from there. A
  statement has 15 seconds.

A product that fails ends the pass, as it does for the incumbent, and the cursor
stays where it was, so the products after it wait until it passes.

Its Pricing target needs SELECT on `platform_policy_documents`,
`pricing_market_trades` and `pricing_tcgplayer_price_signals`; SELECT and UPDATE
on `pricing_market_price_estimates`; SELECT, INSERT, UPDATE and DELETE on
`pricing_market_estimate_closer_cursors`; SELECT, INSERT and UPDATE on
`event_store_streams`; and SELECT and INSERT on `event_store_events` with its
position sequence. Its control role needs SELECT, INSERT and UPDATE on
`platform_scheduled_runners` beside the lease grants.

## Differences from the incumbent's projection

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- An array or object bound directly stalls the group without writing. The
  incumbent sends an array as a PostgreSQL array literal and an object as its
  `JSON.stringify` text, which this port does not build, so the group needs a
  handback to pass it.

## Evidence and cutover

`market-estimate-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares the table, the checkpoint, the ledger and
quarantine through estimates and the estimate guard, numeric and radix
members, bands, offsets and fractions in times, handback in both directions,
replay in place, operator rebuild, the handler's throws, PostgreSQL
rejections and retries, the array and object stalls with their handback and a
replay that stops on blocked streams.

It also compares the closer with the worker's own scheduled runner over the same
sales and signals: the facts with their streams, the rows Pricing's projection
makes of them, and the cursor. It goes through every source and gate, unchanged
estimates, changed, refused and removed dials, an estimate of the day before, a
new sale, an estimate whose sales are gone, a stored cursor, a full page,
handover both ways, a product that fails and a pass cut short. The unit tests reproduce blends
recorded from the incumbent. Before the closer's cutover, time its candidates
statement on the target against its 15 seconds.

Before wiring, census the stored
estimates for array or object members, because one such fact stalls the
group until a handback. The cutover needs the runbook's readiness
fingerprint and handback rehearsal like any other group.
