# Pricing market price estimate projection and closers runner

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

## The demand curve closer

`postgres::run_demand_curves` is one leased pass of the scheduled job
`pricing.demand-curve-closer`, with the lease and schedule row of its name as
above. A pass reads the active policies `pricing.demand-curve`,
`pricing.market-estimate`, `pricing.market-stat-hygiene` and
`pricing.provider-observation`, and lists up to 500 products after the stored
cursor, and the rest of the last one's tuples: those a provider's condition,
variant and language name alone, and those with a served curve. Products that are offered, stocked or held come first. Each
has a transaction of its own:

1. It reads the weekly sales, the latest capture with its asks, the provider's
   sales and the platform's trades, and calculates the curve as
   `calculateDemandCurve` does. Sales or listings that contradict themselves
   (`contradictsItself`) set no price: such sales are left out, and in place of
   such listings it takes the newest good ones that are still fresh.
2. Without a curve, it ends the served one, if the same condition, variant and
   language built it.
3. A curve of the fingerprint already served only stays fresh for longer.
   Otherwise it ends the served version, writes the next one with its points,
   and appends `pricing.liquidity-estimated`.
4. The last product of the pass moves the cursor as the estimates closer does.

It differs from the incumbent in these ways:

- It reads its policies from the table at each pass, as the estimates closer
  does. Of the hygiene and observation policies it checks only the members that
  a curve takes, so another member out of its range does not end the pass.
- It reads only the newest event of a product's stream, whose version and
  fingerprint are all that the incumbent takes of it.
- Provider sales are ordered by the bytes of their fingerprints. The incumbent
  uses `localeCompare`, which is the same order for lowercase hexadecimal text.
- A pass has 60 seconds and starts no tuple after 30, and a statement has 15
  seconds. The cursor then stays at the last product with no tuple left. When not
  even the first was finished it moves past that one, whose other tuples wait for
  the next round.
- It knows only the two built-in sources of sales. The incumbent can register
  others with `registerCurveBuilder`, which nothing in the platform calls.
- It does not report the incumbent's counters, nor count the tuples that name no
  product or several.

A stored time enters the fingerprint as PostgreSQL's text for it. The role that
runs this job must therefore have the `TimeZone` and `DateStyle` of the
incumbent's, or the first pass after a handover builds every curve again.

A version that its stream does not know, a refused policy or any other failure
ends the pass, as it does for the incumbent.

Its Pricing target needs SELECT on `platform_policy_documents`,
`pricing_market_trades`, `pricing_external_market_captures`,
`pricing_external_weekly_sale_buckets`, `pricing_external_sale_observations`,
`pricing_external_listing_snapshots`, `pricing_external_listing_ask_depth`,
`pricing_market_listing_inputs`, `pricing_inventory_item_inputs` and
`pricing_inventory_hold_inputs`; SELECT, INSERT and UPDATE on
`pricing_demand_curve_versions` and `pricing_demand_curve_closer_cursors`;
INSERT on `pricing_demand_curve_points`; and the event store and control grants
of the estimates closer.

## Powers, logarithms and exponentials

Both closers compute them with Pricing's `native-js-math`, as Node does on x86-64
Linux, to the last bit. Builds before that took them from the C library they were
linked against, which answers some with another last bit. That can move an estimate
on half a cent by a cent, or count a sale at a curve's own price or not.

- A replay, a recovery or a rebuild of the projection writes the numbers of each fact
  as they are and calculates none, so it changes no stored value. The subscription
  version, the revision and the checkpoint must stay as they are.
- A closer's next pass calculates anew. An estimate that comes out differently is
  published like any other change. A curve is written only under a new fingerprint,
  so one of an earlier build is served until its evidence or a policy changes. The
  fingerprint names `MODEL`, which must stay the incumbent's.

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
handover both ways, a product that fails and a pass cut short. The unit tests
reproduce blends recorded from the incumbent.

The demand curve closer is compared in the same way: its versions, points, facts
and cursor. It goes through each way to weigh conditions, each state of the
provider's listings, products without a curve, unchanged, changed and ended
curves, a renamed provider variant, every dial of the four policies, a refused
policy, a full page, handover both ways, a version unknown to its stream and a
pass cut short. The unit tests reproduce twelve recorded curves and the digest
of 600 random ones.

Before the cutover of either closer, time its candidates statement on the target
against its 15 seconds.

Before wiring, census the stored
estimates for array or object members, because one such fact stalls the
group until a handback. The cutover needs the runbook's readiness
fingerprint and handback rehearsal like any other group.
