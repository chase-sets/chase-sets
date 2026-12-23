# Pricing repricing evaluation projection and activity digest runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-repricing-evaluation-projection` (source and target Pricing,
subscription `pricing.pricing-repricing-evaluation-projection` version 1,
revision 2, checkpoint `pricing-repricing-evaluation-projection:pricing:v1`,
streams under `pricing.`), its leased replay-only recovery and the operator's
blocked-stream retry. Its settings are checked against Pricing's worker-graph
contract, `context.json` and the repricing engine's handler set, and its
statements against the incumbent's text. This crate has no worker selection,
grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `pricing.repricing-policy.evaluated` fact runs the
incumbent's three statements in its order, inside the pass's own transaction:

1. The evaluation row, once per evaluation ID.
2. The listing facts. A no-op upsert first locks each listing's outcome row,
   first arrivals included, in listing order.
3. Each listing's current outcome, recomputed from the facts after its
   compaction boundary: the latest evaluation, the start of the run held at
   the floor, and the last applied shipping comparison.

The binds are the text node-postgres sends:

- Undefined and null bind NULL; numbers and booleans bind JavaScript's
  `String`. PostgreSQL parses each for its column, so a missing value, a
  fractional count or an unparseable time is refused on both sides and
  quarantines the stream.
- `listings` binds as its `JSON.stringify` text. PostgreSQL refuses anything
  but an array of objects that each have a listing ID and a floor clamp, and an
  evaluation that names one listing twice.
- An absent or null `trigger` makes the handler throw, which quarantines the
  stream before any write. Another value without the members binds NULL.
- The listing IDs of the third statement are read only after the second has
  run, as in the incumbent.

The plan is `plan` in `src/lib.rs`; the writes run in `src/postgres.rs`,
checked for their placeholder counts and types. A statement may take the
incumbent's 30 seconds, not the 5 the other runners allow: the recompute reads
every retained fact of each listing, and it can wait behind the compaction's
row locks.

The group's reset is replay-only, as `context.json` declares. The daily
repricing digest (below) compacts old facts into the outcome row: it takes the
same row locks, and it reads this group's checkpoint before it requests a day's
digests. A replayed evaluation at or before a listing's
compaction boundary adds its fact again and leaves the outcome alone, which the
next compaction clears, on both sides.

## The daily activity digest

`postgres::run_activity_digest` is one leased pass of the scheduled job
`pricing.repricing-activity-digest` on the shared runner's `postgres::job`. It
takes the incumbent worker's lease `job:pricing.repricing-activity-digest` and
claims the job's row in `platform_scheduled_runners`, so one of the two workers
runs it for each interval. Each step has a transaction of its own:

1. The first pass ever records yesterday as the baseline: every evaluation
   stored so far counts as digested.
2. Every UTC day that closed the settling time ago is captured in order. Its
   members are the evaluations recorded before its end and above the position
   the day before it was assigned through, up to the event store's gap-safe
   head.
3. Each captured day is requested in order, once this group's checkpoint has
   passed the day's last member and every member's evaluation row is stored: one
   `pricing.repricing-activity.digest-requested` for each seller, with the
   mark on the day in the same transaction. A seller whose stream already holds
   the request gets no second one. The stream is read under the day's row lock,
   which both workers take first, so two passes cannot both find it empty. A day
   that has to wait holds the days after it.
4. Facts older than 90 days whose day is requested, or that the baseline
   covers, are compacted into their listing's outcome. The newest fact of each
   listing is kept.
5. The pass fails when a day has waited `digestLagWarnHours` since it closed.

The dials come from the policy `pricing.repricing-management`, read once per
pass. A value it refuses ends the pass before any step.

It differs from the incumbent in these ways:

- The incumbent logs `pricing.repricing-digest.delayed` for a late day and its
  pass succeeds. The host has no log of its own that is kept, so this pass fails
  after its other steps and the worker logs the failed job at each interval
  until the day is requested. The failed pass is not recorded as completed.
- A capture reads the head itself. The incumbent reads it once for all the days
  of a pass. The later head can only add evaluations that were recorded before
  the day ended and committed since.
- The head's lock keeps appends out while it is held, so it is released at a
  savepoint and not kept until the capture commits.
- The checkpoint is read in each day's transaction, so a day whose evaluations
  arrive during the pass need not wait for the next one.
- A pass has 60 seconds and starts no step after 30. The steps it did not reach
  run at the next interval. A statement may take the incumbent's 30 seconds.

Its Pricing target needs SELECT on `platform_policy_documents`,
`event_subscription_checkpoints` and `pricing_repricing_policy_evaluations`;
SELECT, INSERT and UPDATE on `pricing_repricing_digest_windows` and
`event_store_streams`; SELECT and INSERT on
`pricing_repricing_digest_window_members` and `event_store_events` with its
position sequence; SELECT and UPDATE on `pricing_repricing_listing_outcomes`;
and SELECT and DELETE on `pricing_repricing_listing_outcome_facts`. Its control
role needs SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the
lease grants.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies the fact, or quarantines it when PostgreSQL refuses
the statement.

- A payload that is not an object (the incumbent's page read refuses it
  itself).
- An object or array bound as a scalar or as a listing ID. node-postgres sends
  an object's `JSON.stringify` text in JavaScript's member order and an array
  as an array literal.
- A number beyond the double range (`1e400`) in a payload, which does not
  parse.

The repricing engine writes none of these. The census before wiring should
look for them.

## Evidence and cutover

`repricing-evaluation-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column of the three tables (times as
stored text), the ledger and quarantine through floor runs, freezes, applied
shipping comparisons, out-of-order and repeated evaluations, handback in both
directions, compaction followed by late and new evaluations, replay-only
recovery and an operator rebuild over compacted rows, the handler's throw,
PostgreSQL rejections with their retries, and the stalls with their handback.

It also compares the daily digest with the worker's own scheduled runner over
copies of the same facts: the windows, their members, the requests with their
streams, and the facts kept, through the baseline, several days in one pass,
every count, two policies and two sellers, a fact recorded after a later one, a
day without facts, a request made already, a day that waits for its evaluations
and is late, an evaluation row that is missing, refused dials, a held day the
incumbent goes on from, and handover both ways. Before the digest's cutover,
time the compaction on the target against its 30 seconds: it locks every
listing's outcome.

The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. The group is required during bootstrap.

An `evaluatedAt` or `frozenUntil` without a time zone is read in the writing
session's `TimeZone`, on both sides. Before handoff, confirm the native target
role and the incumbent's pool resolve the same `TimeZone` default.
