# Pricing bulk price jobs

The opt-in `native-postgres` feature runs one leased pass of Pricing's durable
job lane `pricing.bulk-reprice-jobs`, on the shared runner's `postgres::lane`. A
`bulk-reprice` job goes through the rows of a price upload, has Marketplace give
each listing its price and stores what became of each row, which its seller can
download.

The worker's native host runs it once `WORKER_NATIVE_JOBS` names
`job:pricing.bulk-reprice-jobs.lane-1`, as staging's worker does. It takes the
incumbent's lease, so the two take turns while both know the lane. The lease is
`job:` and the runner's name: `job:job:pricing.bulk-reprice-jobs.lane-1`.

A pass claims the lane's row in `platform_scheduled_runners` and then works for up to
five seconds, on one job after another. A claim lasts 120 seconds, as the incumbent's
does, and every transaction renews it before it writes.

A wave is as many rows as Pricing's policy says. The lane reads what its SKUs
stand for from Inventory and its listings from Pricing, decides which rows
Marketplace is asked for, and asks for as many prices at a time as Marketplace's
own policy allows in one transaction
(`chase-sets-marketplace-listing-command-runner`). It stores the outcomes of each
such part before it asks for the next, and those of the rows it does not ask
Marketplace about before the first.

## No price is given twice

Each price has the incumbent's key, made of the job, the wave and the listing, and
the wave is the incumbent's batch in Marketplace. Marketplace records the outcomes
of a batch in the transaction that gives the prices. A job that is picked up again
after an answer was lost asks with the same keys, and Marketplace answers with what
it recorded, whichever runtime asked first. A row whose outcome is known is not asked
for again at all.

Before a price is asked for, its row is stored as `unconfirmed` with the listing it goes
to and the price that listing had. A later attempt asks for the same listing with the
same key, whatever the row's SKU stands for by then. Where that same request cannot be
made again, the row stays `unconfirmed`.

## Every row has a result

Once a job has ended, each row of its upload says what became of it:

- `applied`, `unchanged` or `failed` where that is known. Only a `failed` one can still
  turn out to be one of the first two.
- `unconfirmed` where nobody can say whether the price was given. Whatever is learned
  later replaces it.
- `failed`, and that its price was not changed, where it was certainly never asked for.
  The attempt that started the job knows that of the rows after those it came to, also
  after a pause. Once the attempts are used up it is known of each row that is not stored
  as asked for, if every attempt gave the job back (`progress.returnedAttempts`). After a
  worker that died it is not.

A job ends with its rows and counts in one transaction. The counts are `applied`,
`unchanged`, `failed` and `unconfirmed`, and add up to `total`.

## How it behaves

Which rows are sent, their keys, and the refusals and words come from `runtime.ts`,
`wave-outcomes.ts`, `csv.ts`, `policy.ts`, `queries.ts` and Inventory's
`account-sku-mappings.ts`, whose text the unit tests pin.

- A job that takes longer than a pass is parked and goes on in the next one, on the
  same attempt and from the row it reached. That place is saved in
  `progress.reached`, which the job's events leave out and its asker is not told.
- A new attempt goes through the upload from its first row and skips those whose
  outcome is known.
- A SKU stands for every item the seller has of its product. Of their listings the one
  that is active or a draft gets the price. Where there are several, the row is refused
  and names their ids.
- A worker that is told to stop gives its job back with the attempt refunded.
- A database error that passes puts the job back to be tried again: after a second
  at first, then after twice as long each time, up to a minute, and up to ten times.
  Saying in its progress that it was given back is a write of its own, so the job's
  readers are told once more than by the incumbent.
- A job whose rows the database refuses for good to store before their prices are asked
  for fails, and no price goes out. The incumbent tries such a job again.
- A price that the database refuses for good stays unknown. The others of its
  transaction are given, each in one of its own.
- A job that is left with rows of unknown outcome fails and tells its seller to check
  those.
- A job without its asker's context, with a row that cannot be read, or without a
  policy that can be read fails in the incumbent's fixed words, and no price is asked
  for. That holds for Pricing's policy and for Marketplace's. The worker's log names
  the job. A row that cannot be read has no result of its own and counts as
  unconfirmed.
- Where such a job stops, the rows of the wave under way count as asked for.
- What the database refuses for good to store of a row is left out: the job fails, and
  the row says that its price is not confirmed.
- A job that was claimed as often as it may be fails the same way in the pass that
  finds it.
- A seller who cancels a job stops it before the next transaction. The cancellation
  gives each row a result, and the lane then adds what it knows: what Marketplace did
  by then, and which rows it never came to. For a job that is parked it does so in the
  same worker's next pass.
- A seller whom Commercial Terms does not have yet gets no price, and each row is
  refused in the sentence for a sales fee that cannot be worked out: Identity is not
  asked for the account.
- Marketplace records a fact of the batch for each transaction. Its entries together
  are those of the incumbent's.
- Progress is saved after each wave, and before a pause.
- Marketplace's readers find what it wrote at their next poll, unless another job or
  group on the host already wakes them for Marketplace.

## Evidence and cutover

`pricing-bulk-reprice-native-runner-parity.db.test.ts`, among the worker's tests,
runs the example binary and the incumbent's own Pricing, Marketplace, Inventory and
Commercial Terms on two sets of schemas of one disposable server, for PostgreSQL 18
and 16. It compares the prices with their contexts, what the batches recorded, the
stream heads, the rows, the jobs, what their readers were told, the row count of
every table, and the notices that wake those who wait. Where the lane has a way of
its own it compares the outcome, or pins what each did.

Its cases include every way a row can end, an upload without its rows, a listing in
several waves, more prices than one transaction takes, the same upload sent again,
an upload over several passes, a stop, a worker that dies while a price is under way,
one that dies after Marketplace answered and before that was stored, a claim and a
lease taken over, two uploads at once, a second worker, a job handed over in each
direction, a cancellation before a job starts, midway, on a later attempt and while it
is parked, what the database refuses for now and for good, what ends a job at once and
midway, a SKU with several items or listings, and a listing that changes or is reserved
meanwhile, also between two attempts. Before each pass it asks what the worker asks to know whether the lane has
work, and compares the answer with what the pass finds, also for eight ways a job can
stand.

The TypeScript worker can take the lane back at any time. A job this lane parked is
started over there on another attempt once its claim ends, and finds the prices it
was given.

The target role needs SELECT on `pricing_market_listing_inputs`,
`pricing_bulk_reprice_job_inputs` and `platform_policy_documents`, SELECT and UPDATE
on `pricing_bulk_reprice_jobs`, SELECT and INSERT on
`pricing_bulk_reprice_job_events`, and SELECT, INSERT and UPDATE on
`pricing_bulk_reprice_rows`. In Inventory it needs SELECT on
`inventory_import_account_sku_mappings` and `inventory_items`. The control role needs
SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the lease grants
every group needs. What the prices need in Marketplace and Commercial Terms is in the
README of Marketplace's commands. The parity spec runs with exactly these.
