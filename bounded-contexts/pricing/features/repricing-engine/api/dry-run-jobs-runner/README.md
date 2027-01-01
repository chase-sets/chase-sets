# Pricing repricing dry runs

The opt-in `native-postgres` feature runs one leased pass of Pricing's durable job lane
`pricing.repricing-dry-run-jobs`, on the shared runner's `postgres::lane`. A
`repricing-dry-run` job shows a seller what a repricing policy would do to each of their
listings before they save it, and what the listings' prices mean for how soon they sell
and what they earn.

A dry run changes nothing. The lane writes the dry run, its traces and its job, and has no
login for Marketplace. It appends no event and queues no work.

The worker's native host runs it once `WORKER_NATIVE_JOBS` names
`job:pricing.repricing-dry-run-jobs.lane-1`, as staging's and
production's workers do. It takes the
incumbent's lease, so the two take turns while both know the lane. The lease is
`job:` and the runner's name: `job:job:pricing.repricing-dry-run-jobs.lane-1`.

A dry run goes in this order. Each step is a transaction that first renews the job's
claim:

1. It takes the dry run up, with the policies that were in force when the job first
   started.
2. It takes the next 500 products of the candidate, reads their rounds
   (`round-inputs-native`), plans them (`round-planner-native`), and stores a trace and
   the Pricing Health of each listing with the product it reached. This repeats until no
   product is left.
3. It sums up what is stored, and completes the dry run and its job.

`src/trace.rs` words a listing's trace, `src/health.rs` works out Pricing Health, and
`src/postgres.rs` reads and writes.

## How it behaves

The outcomes, reasons, figures and words come from `dry-run.ts`, `health-summary.ts` and
`domain/round.ts`, whose text the unit tests pin.

- A slice works for five seconds. A longer dry run is parked and goes on in the next pass,
  on the same attempt, after the last product it stored.
- A worker that is told to stop gives its job back with the attempt refunded.
- A trace that is stored already stays as it is.
- The policies stay those of the job's first start, whichever attempt or pass goes on with
  it. The incumbent reads them again on each attempt.
- A database error that passes puts the job back to be tried again: after a second at
  first, then after twice as long each time, up to a minute, and up to ten times. The
  dry run keeps the products it has stored and goes on after them.
- Commercial Terms that cannot be read do the same.
- A candidate that cannot be planned, a policy that cannot be read, a request from
  before its economics, or what the database refuses for good fails the dry run and its
  job in one transaction, with "This preview failed. Run it again before you activate the
  policy.". The worker's log names the dry run in the lane's next pass.
- A job that was claimed as often as it may be fails the same way with its dry run, in
  the pass that finds it. A dry run that a policy was already activated from stays as it
  is.
- What this port does not know fails a dry run too: a kind of rule or of supply, or a
  sales fee with a share of a basis point. The incumbent goes on with those.
- A job without its dry run fails at once with "Repricing dry run not found.".
- A price that rises from 0.00 counts with the largest rises.
- A dry run that has traces from before Pricing Health was kept has no Pricing Health.

## Evidence and cutover

`pricing-repricing-dry-run-native-runner-parity.db.test.ts`, among the worker's tests,
runs the example binary and the incumbent's own services on two sets of schemas of one
disposable server, for PostgreSQL 18 and 16. It compares every column of the dry runs and
their traces, the jobs, what their readers were told, the row count of every table, and
the notices that wake those who wait. After each case it also compares the heads of
Marketplace's and Pricing's event streams with those from before the first.

Its cases include which listings a candidate covers, each way a listing can end,
Pricing Health in two currencies, a seller without terms, 10,000 listings, a dry run
over two passes, a stop, a worker that dies, a claim and a lease taken over, a second
lane and a second worker, a job handed over in each direction, policies that change
meanwhile, what the database refuses for now and for good, and what ends a dry run.
Before each pass it asks what the worker asks to know whether the lane has work, and
compares the answer with what the pass finds, also for eight ways a job can stand.

`repricing-dry-run-native-parity.db.test.ts`, beside this crate, does the same with
generated markets, on both versions too. It tries a policy of each seller of 60 stored
pages, which have to reach each outcome the spec lists, and compares the dry runs, their
traces with their Pricing Health, and the jobs.
`PRICING_REPRICING_DRY_RUN_DATABASE_PARITY_SEED` and `_PAGES` pick other pages.

The TypeScript worker can take the lane back at any time. It goes on after the last
product that is stored, once the claim of a parked job ends.

The target role needs SELECT on what the README of `round-inputs-native` lists, SELECT
and UPDATE on `pricing_repricing_dry_run_jobs` and `pricing_repricing_dry_runs`, and
SELECT and INSERT on `pricing_repricing_dry_run_job_events` and
`pricing_repricing_dry_run_traces`. In Commercial Terms it needs SELECT on `commercial_terms_account_pages` and
`platform_policy_documents`, and in Inventory on `inventory_channel_sku_links`. The
control role needs SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the
lease grants every group needs. The parity spec runs with exactly these.
