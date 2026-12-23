# Pricing market rollups closer

The opt-in `native-postgres` feature runs one leased pass of
`pricing.market-rollups-closer` on the shared runner's `postgres::job`. It
derives again, from the Trades Tape and the listing and offer inputs:

- a daily rollup of every product and UTC day the tape changed on lately or
  queued, one row for each currency;
- the platform's rollup of each of those days;
- today's market state and the current aggregate of up to 500 products, with a
  realtime patch for those the pass found trades of.

This crate selects nothing. A worker hands a job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

A pass takes the lease `job:pricing.market-rollups-closer` and claims the job's
row in `platform_scheduled_runners`, as the worker's own runner does, so while
both workers know the job only one of them runs it in each interval. It reads
the policy, up to 100 queued days, up to 500 product days of the trailing window
and up to 500 products, and then does each thing in a transaction of its own:

1. Each queued day, oldest first: its rollup, the platform's day, its product,
   and then its acknowledgement, which leaves a day queued again meanwhile.
2. The product days of the trailing window that were not queued, taking turns with
   the products not served yet. Those start with the ones that have no market
   state today, then the ones served longest ago.
3. The platform's days among the trailing window's.

Each pass lists the window's days again, so the turns keep them from using up
every pass before the products are served. The window's limit of 500, or a pass
that ends before its last days, leaves nothing behind for good: a sale, and each
later change to a sold line, queues that line's day, and the queue is served
first. Only an order's creation, which comes before them, queues nothing.

A day keeps the policy revision its first rollup was bound to. A day without one
takes the revision that covered its close and was recorded before it, or the
compiled launch values.

## Differences from the incumbent

- The incumbent acknowledges the queued days at the end of its pass. A pass here
  acknowledges each day once everything that depends on it has run, so a pass
  that fails or runs out of time keeps what it finished.
- A pass stops starting items once it has used half its 60 seconds, and counts as
  completed all the same: `last_completed_at` moves and the rest wait for the
  next one. While the queue alone uses all of that, no other product is served.
- A statement may take 15 seconds. The three lists are read together, so one that
  takes longer ends every pass with an error before anything is served, the
  queue included.
- The pass counts the steps it ran. The incumbent counts its rollups, states and
  aggregates, and logs the number of sold trades without a currency. This port
  does not count those trades.
- A policy's dials must be JSON numbers. The incumbent converts whatever it finds
  with `Number()`, so a text, a boolean, a null or an array of one may pass
  there, and the command that stores a policy keeps the value as it was sent.
  Such a dial ends a pass here.
- The policy is read from the database in every pass. The incumbent may use one
  it read earlier, for as long as its cache allows or while the database cannot
  be read.
- Rollups and market states are stamped with the database's time rather than the
  worker's. The pass's own day, its windows, the aggregates and the realtime
  patches keep the worker's.

On both sides a policy that does not decode, or a day bound to a revision that
nothing recorded, ends the pass and leaves `last_completed_at` as it was. Such a
queued day holds back everything behind it until it is mended.

## Evidence and cutover

`market-rollups-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's own runner on separate schemas of one disposable database and
compares the rows of all four tables, the queue, the realtime outbox with its
topics, the row count of every table and the schedule rows.

Before cutover:

- Read the active `pricing.market-stat-hygiene` document and its history, and
  confirm that every dial is a JSON number.
- Time the statements that list the products and the trailing window's days on
  the target, and again as the tape grows. Neither has an index of its own. Past
  15 seconds each, or 30 together, a pass serves nothing.

The target role needs SELECT on `pricing_market_trades`,
`pricing_market_listing_inputs`, `pricing_buyer_offer_inputs`,
`pricing_market_trade_linkage_clusters`, `platform_policy_documents` and
`platform_policy_document_history`, SELECT, INSERT, UPDATE and DELETE on
`pricing_daily_product_rollups` and `pricing_product_market_aggregates`, SELECT,
INSERT and UPDATE on `pricing_market_state_snapshots` and
`pricing_platform_daily_rollups`, SELECT and DELETE on
`pricing_market_trade_rollup_rederive_queue`, and the realtime outbox grants
that a projection which publishes patches needs. The control role needs SELECT,
INSERT and UPDATE on `platform_scheduled_runners` beside the lease grants every
group needs.
