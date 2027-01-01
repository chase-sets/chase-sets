# Pricing recommendation jobs

The opt-in `native-postgres` feature runs one leased pass of Pricing's durable
job lane `pricing.recommendation-jobs`, on the shared runner's `postgres::lane`:

- A `refresh` job proposes a price for each of a seller's active and draft
  listings, and a listing for each item with stock left to list.
- An `apply-approved` job has Marketplace give listings the prices a seller chose and
  list the items the seller chose, each at the price the seller was shown, and tells
  each recommendation what became of it. An `apply` job is one an earlier release
  queued, without those prices.
- A `dismiss` job dismisses the recommendations a seller chose, one work unit
  for each.

The worker's native host runs it once `WORKER_NATIVE_JOBS` names
`job:pricing.recommendation-jobs.lane-1`, as staging's and production's
workers do. It takes the incumbent's lease, so the two take turns while both know the lane. The lease is
`job:` and the runner's name: `job:job:pricing.recommendation-jobs.lane-1`.

A pass takes the lease, claims the lane's row in `platform_scheduled_runners`
and then works for up to five seconds, on one claim after another. A claim
lasts 120 seconds, as the incumbent's does, and every transaction renews it
before it writes. A refresh reads all its candidates at once and serves the
first alone and then ten at a time, each ten in one transaction with the
progress it saves. A dismissal, its unit and its job's progress are one
transaction.

An apply asks Marketplace for one recommendation after another until the pass is
spent, each in a transaction of Marketplace's database under the job's claim
(`chase-sets-marketplace-listing-command-runner`). Then it tells the
recommendations what was decided, the first alone and then ten at a time, each
ten in one transaction with the progress it saves. What was done and not told
before a crash is asked for again, and Marketplace finds that it did it.

## How it behaves

Which candidates there are, what they are worth, and the ids, events, refusals and
words come from `runtime.ts` and `domain.ts`, whose text the unit tests pin.

- A refresh or an apply that takes longer than a pass is parked and goes on in the
  next one, on the same attempt. A refresh reads its candidates again then, so a
  slice goes by the prices, and has the observed time, of when it began.
- A refresh that is picked up again goes on from what its streams already say.
- A worker that is told to stop gives its job back with the attempt refunded.
- A stream that moved under a proposal, or a database error that passes, puts
  the job back to be tried again: after a second at first, then after twice as long
  each time, up to a minute, and up to ten times.
- A unit is tried again after the same waits. It fails on its 100th attempt, after
  about an hour and a half, or once its claims were lost ten times in a row, as when
  its work ends the worker each time. The rest of its job waits with it until then,
  and other work goes on.
- A statement the database refuses undoes the ten candidates it was among, and
  the job fails. So does a job with a candidate the domain refuses, and what was
  proposed before it stands.
- A job or a unit that fails says so in the incumbent's fixed words for its kind,
  never in those of the error.
- A job whose payload names no seller fails. So does a job or a unit that needs a
  stored fact which cannot be read, without another attempt.
- Listings are served in the order of their ids and then items in the order of
  theirs.
- Progress is saved after every ten candidates.

- A stream is read from its last proposal on, because a proposal sets all that
  these commands ask of it. A gap before that one goes unnoticed. One after it
  fails the job.
- A pass takes several claims.

An apply, beside what the README of Marketplace's commands says of each:

- Its first attempt goes in the order of the seller's feed. Each one after that
  begins one recommendation further, so one that ends every attempt does not keep
  the others from their turn.
- A price goes out only as its seller was shown it, and only over the listing's
  price if that is both the one it was recommended against and the one the seller
  saw. A listing that has the recommended price already counts as applied. A new
  listing, too, is made only at the price its seller was shown.
- Of all the recommendations a job names for one listing, only the one proposed
  last can give the listing its price. The others are refused, in every pass, even
  where the last one failed, was dismissed or has no price. If one of them cannot be
  read, nobody can say which is the last, and none of that listing's is applied.
- A new listing's id comes from its recommendation, with a number behind it once the
  recommendation was applied before. If that listing exists already, it counts as
  applied when it is as recommended. It is refused when it was withdrawn or has
  another price, currency or quantity.
- A recommendation that was dismissed is not applied, even before the seller's feed
  knows that it was.
- Nothing is told, or shown to who asked, before the pass stops asking Marketplace.
- A recommendation stays as it is, and the job goes on and names it as unconfirmed,
  when Marketplace does not decide it, when its stream is missing or cannot be read,
  or when the database refuses its mark for good. Its seller can apply it again. Ten
  marks the database refuses are told one at a time until that one is found.
- One that is picked up again goes on with the recommendations it has not told yet.
  Whom it told is saved with the marks in `progress.told`, as places in the list the
  asker sent. The job's events leave that out, and reading the job itself shows it. A
  recommendation is told and counted once in a job, also if it is proposed again
  meanwhile.
- A job that another runtime began has no such list. It is started over, and finds
  what was applied by Marketplace's receipts.

- Marketplace's readers find what it wrote at their next poll, unless another job or
  group on the host already wakes them for Marketplace.

## Evidence and cutover

`recommendation-jobs-native-runner-parity.db.test.ts` runs the example binary
and the incumbent's own services on two databases of one disposable server, for
PostgreSQL 18 and 16. It compares the stored events with their contexts, the
stream heads, the row count of every table, the jobs, their units, what their
readers were told, and the notices that wake those who wait. Where the lane has a
way of its own it compares the events, or pins what the lane did.
Its cases include each source of a price, every state a recommendation can be
in, refused candidates, jobs out of attempts, a unit tried often and one whose
claims are lost, a stream that moves under a proposal, a refresh over several
passes, a stop, a worker that dies, a claim and a lease taken over, database errors
that pass and that do not, a fact that cannot be read, and a job handed over in each
direction.

`pricing-recommendation-apply-native-runner-parity.db.test.ts`, among the worker's
tests, does the same for `apply` with the incumbent's own Marketplace and
Commercial Terms, each runtime in schemas of its own. Its cases include the
refusals of a price and of a new listing, what the seller was and was not shown, a
job an earlier release queued, a set that is applied again, recommendations made
again, two jobs for one set, two recommendations for one listing in one pass, over
two passes and
around a crash, an apply over several passes, one proposed again meanwhile, a stop,
a crash before and while the recommendations are told, a claim and a lease taken
over, a listing that changes or is reserved meanwhile, what the database refuses for
now and for good, wakes, and a job handed over in each direction. Before each pass it
asks what the worker asks to know whether the lane has work, and compares the answer
with what the pass finds, also for 15 ways a job and a unit can stand.

Before cutover:

- Let the lane end the jobs it began before the TypeScript worker takes the lane
  back. A job it parked is started over there, on another attempt.
- Time both candidate statements for the largest seller on the target. A
  statement may take 15 seconds, and a refresh reads both in each slice.

The target role needs SELECT on `pricing_market_listing_inputs`,
`pricing_market_price_estimates`, `pricing_buyer_offer_inputs`,
`pricing_inventory_item_inputs`, `pricing_inventory_hold_inputs` and
`pricing_recommendation_pages`, SELECT and UPDATE on
`pricing_recommendation_jobs` and `pricing_recommendation_work_units`, SELECT
and INSERT on `pricing_recommendation_job_events` and `event_store_events`,
SELECT, INSERT and UPDATE on `event_store_streams`, and USAGE on the sequence of
the events' position. The control role needs SELECT, INSERT and UPDATE on
`platform_scheduled_runners` beside the lease grants every group needs. What an
apply needs in the other two contexts is in the README of Marketplace's commands.
The parity specs run with exactly these.
