# Pricing repricing rounds

The opt-in `native-postgres` feature runs one leased pass of Pricing's durable job lane
`pricing.repricing-evaluation-jobs`, on the shared runner's `postgres::lane`. Each job is
one round: a signal about a product has every policy that prices listings of that product
look at them again.

The worker's native host runs it once `WORKER_NATIVE_JOBS` names
`job:pricing.repricing-evaluation-jobs.lane-1`, which no environment does. It takes the
incumbent's lease, so the two take turns while both know the lane. The lease is
`job:` and the runner's name: `job:job:pricing.repricing-evaluation-jobs.lane-1`.

A round goes in this order. Each step is a transaction that first renews the job's claim
and the product's lease:

1. It takes the lease that admits one round of a product at a time, in the incumbent's
   own table and under its key.
2. It reads what the round is planned from (`round-inputs-native`), and
   `round-planner-native` plans it.
3. It reserves the changes its sellers may still make that day, and keeps on the job
   which listings those are for.
4. It asks whether each policy still prices anything, and what a pause or its end asks of
   each listing.
5. It has Marketplace pause, price and publish, one command after another, each in a
   transaction of Marketplace's database under the job's claim
   (`chase-sets-marketplace-listing-command-runner`).
6. In one last transaction it counts the round for the product's spiral breaker, gives
   back the changes it did not use, records one evaluation for each policy, gives up the
   product's lease and ends the job.

`src/round.rs` decides, `src/policy.rs` reads the engine's policy, and `src/postgres.rs`
with `src/postgres/tables.rs` reads and writes.

## How it behaves

What a listing may be asked, what its trace says and the ids and keys come from
`api/runtime.ts` and `domain/`, whose text the unit tests pin.

- A slice sends new commands for 20 seconds. A longer round is parked and goes on in the
  next pass, on the same attempt. It then plans again, from prices it may have changed
  itself, and sends again what it sent before. Marketplace answers those from its
  receipts. Only then does it send new ones, and at least one.
- A round that finds its product's lease taken gives its job back, to be tried again after
  a second at first, then after twice as long each time, up to a minute, and up to ten
  times. The incumbent waits for the lease as long as it takes. A round that loses the
  lease later does the same. The incumbent fails such a job once it sent something.
- It does not look for the session lock that a release before the lease table held.
- A command Marketplace cannot decide counts as one that failed, and the round goes on.
  So does one for a listing that an open request has reserved.
- Terms that cannot be read leave out that seller's prices, and the other sellers get
  theirs.
- A policy that cannot be planned is left out, as the README of `round-inputs-native`
  says. The others have their round and are recorded, and the job then fails and names the
  policies it left out. The incumbent fails the whole round. Nothing asks for those
  policies again before the product's next signal.
- A worker that is told to stop gives its job back with the attempt refunded.
- The evaluations of a round are recorded all together, as the incumbent does. The
  incumbent then ends the job in a transaction of its own; here that is the same one.
- `progress.changesReserved` is the incumbent's own, so either runtime goes on with what
  the other reserved. `progress.commandsSent` is this lane's. Readers are shown neither.
- The incumbent logs a tripped spiral breaker and each command that failed. This lane logs
  neither. The evaluation has both, in `spiralBreaker` and in the listing's trace.
- Shadow goals stay in TypeScript. None is registered.

A round that sent so much that its receipts alone take longer than a pass never gets
further. A pass lasts 60 seconds at most, and a receipt takes milliseconds, so that is a
round of thousands of listings.

## Evidence and cutover

The unit tests cover the plan of a round, each step and each trace, the breaker, the parts
of a long evaluation, and the policy.
`pricing-repricing-evaluation-native-runner-parity.db.test.ts`, among the worker's tests,
runs the example binary and the incumbent's own services, each runtime in schemas of its
own, on PostgreSQL 18 and 16.

The target role needs in Pricing what the README of `round-inputs-native` lists, and:

- SELECT on `pricing_repricing_halts`, `platform_policy_documents` and
  `platform_policy_document_history`.
- SELECT and UPDATE on `pricing_repricing_evaluation_jobs`.
- SELECT and INSERT on `pricing_repricing_evaluation_job_events` and
  `event_store_events`.
- SELECT, INSERT and UPDATE on `event_store_streams`,
  `event_owner_stream_invalidations`, `pricing_repricing_product_round_cooldowns`,
  `pricing_repricing_daily_change_budgets` and
  `pricing_repricing_policy_listing_pauses`, and the same with DELETE on
  `pricing_repricing_product_round_leases`.
- SELECT and UPDATE on `event_owner_stream_reservations`.
- USAGE on the sequence of the events' position.

The control role needs SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the
lease grants every group needs. What a round needs of Marketplace and Commercial Terms is
in the README of Marketplace's commands. Of Inventory it needs SELECT on
`inventory_channel_sku_links`. The parity spec runs with exactly these.

A right the login lacks in Marketplace does not fail a round: the commands that need it
count as failed, as any do that the database refuses. After the lane is first listed,
read the evaluations of its first rounds for `command-error`.
