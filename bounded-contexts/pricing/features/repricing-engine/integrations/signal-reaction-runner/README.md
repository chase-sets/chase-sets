# Pricing repricing signal reaction and daily sweep runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`pricing-repricing-evaluation-reaction` group (target Pricing, revision 1): its
Marketplace subscription (eight listing facts, checkpoint
`pricing-repricing-evaluation-reaction:marketplace:v1`, manifest order 31) and its
Pricing subscription (`pricing.market-price.estimated`, checkpoint `...:pricing:v1`,
order 32), both under the group lease
`projection-group:pricing.pricing-repricing-evaluation-reaction` on the shared
runner's `run_group_fenced`, `recover_group_fenced` and `retry_group_fenced`. Its
settings are checked against the worker graph and `context.json`, and the
incumbent's sources are pinned by length and hash. The native host registers the
group as `repricing-signal`, off unless a worker selects it, and serves it only
with the commit wake decision for Pricing. This crate has no grant, readiness,
session or serving change.

Each fact applies in a transaction of its own and queues at most one durable
`repricing-evaluation` job, `repricing-evaluation:<event id>`:

- A listing that was created, repriced, capped, published, paused, removed after
  reports, removed by an operator or withdrawn is a competing ask that changed. A
  price the engine itself set is skipped, and so is a listing Pricing does not
  know. The first signal takes the product's round:
  no other ask queues an evaluation until the cooldown of the repricing policy in
  force passes, or while the product is frozen.
- An estimate whose amount moved queues an evaluation whatever the cooldown. Only
  a freeze holds it back.
- The job, its first `status` event and the `durable_job_events` notification are
  written with the fact's checkpoint. A job that is stored already is kept, tells
  nobody, and leaves the round taken.

A product's first round closes its freeze to exact repricing requests, as the
incumbent's `applyOwnerPredicateChange` does: each open request that holds the
freeze gets its final outcome in Marketplace, on the Marketplace source session,
before the round is written. The shared runner does this through
`Projection::TERMINALS` and `Handler::predicate_write`.

## The daily drift sweep

`postgres::run_drift_sweep` is one leased pass of the scheduled job
`pricing.repricing-drift-sweep` on the shared runner's `postgres::job`. Once a UTC
day it queues an evaluation of every product that has an assigned listing, active
or paused for want of a policy input, so that a quiet listing's price is still
checked. The native host registers the job, and a worker hands it over when
`WORKER_NATIVE_JOBS` lists it, which is empty by default. A pass takes the lease
`job:pricing.repricing-drift-sweep` and claims the job's row in
`platform_scheduled_runners`, as the worker's own runner does, so while both know
the job only one of them runs it in each interval.

The job of a product and day is
`repricing-evaluation:daily-drift-sweep:<day>:<item>:<product>`, so a day queues
each product once. A product whose round is frozen or cooling down when the sweep
reaches it is passed over until the next day. The sweep takes no round.

It differs from the incumbent in this:

- A pass reads one page of 5,000 products and stops starting them once it has used
  half its 60 seconds. It then keeps its place in
  `pricing_repricing_daily_sweep_cursor`, in the incumbent's form, and the next
  pass goes on from there. The incumbent serves the whole day in one pass and
  keeps its place after every 500.
- A sweep that is not done by midnight UTC starts again with the new day, so the
  last products would be missed every day. At the default interval of five minutes
  a day has 288 passes, which is at most 1,440,000 products.
- A pass that goes on from an earlier one judges each round at its own start, not
  at the start of the day's first pass, so a round whose cooldown ended in between
  is evaluated that day and not passed over.
- Each product commits with its job. One that fails ends the pass where it is and
  leaves the place as it was, and the next pass passes over the jobs stored
  already.
- A statement may take 15 seconds, the one that lists the products included.


- Marketplace source: SELECT on the event store and its position sequence, SELECT
  and UPDATE on `event_request_terminals`, and SELECT on
  `event_configuration_store_identity`. This source role writes, unlike most.
- Pricing source: SELECT on the event store and its position sequence.
- Pricing target of the reaction: SELECT on `pricing_market_listing_inputs` and
  `platform_policy_documents`; SELECT, INSERT and UPDATE on
  `pricing_repricing_product_round_cooldowns`; SELECT and INSERT on
  `pricing_repricing_evaluation_jobs` and
  `pricing_repricing_evaluation_job_events`; SELECT and UPDATE on
  `event_owner_stream_reservations`; SELECT, INSERT and UPDATE on
  `event_owner_stream_invalidations`; and the group's lease, checkpoint, ledger,
  cascade progress, quarantine, generation and marker tables.
- Pricing target of the sweep: SELECT on `pricing_market_listing_inputs`,
  `pricing_repricing_policies`, `pricing_repricing_policy_assignments` and
  `pricing_repricing_product_round_cooldowns`; SELECT and INSERT on the two job
  tables; and SELECT, INSERT and UPDATE on
  `pricing_repricing_daily_sweep_cursor`. Its control role needs SELECT, INSERT and
  UPDATE on `platform_scheduled_runners` beside the lease grants.

## Differences from the incumbent

- The policy is read for every ask. The incumbent caches it for up to a second,
  so it can take a round with the policy that was in force just before.
- A policy number stored as text or as a list, and a window bound outside the
  years 100 to 9999, stall the member. The incumbent coerces the first with
  `Number`.
- An estimate whose `catalogItemId` or `productId` is not text stalls the
  member. The incumbent queues a job that names no product.
- A payload that is not an object stalls the member without writing, as the
  incumbent's page read refuses it itself.
- A request that holds the freeze but has no terminal in Marketplace leaves the
  fact unapplied. The incumbent quarantines its stream at once. This runner tries
  again for a minute and then quarantines it. Either way the stream needs an
  operator's retry once the request has its terminal.
- Recovery is the incumbent's `replay-only` rebuild over both subscriptions. It
  runs both members in rounds and settles once neither has a blocked stream.

## Replay

A replay handles every past fact again. A job that is still stored is kept. For
each moved price whose job was swept since, it queues the evaluation again, and
for an ask it does so where the product's cooldown has passed. The incumbent does
the same. An evaluation reads current prices, so a repeated one costs work but
does not act on the old price. Confirm that the group's generation is `active`
before cutover, because a missing row starts a replay.

## Evidence and cutover

`repricing-signal-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's group runner on separate schemas of one disposable
database, with two Marketplace schemas because the reaction writes there. It
compares the jobs, their events, the notifications a listener hears, the rounds,
the freeze's reservations and invalidations, Marketplace's request outcomes, both
checkpoints, the ledger and the quarantine through:

- every fact kind, an unknown listing, the engine's own price and prices that did
  and did not move
- handback in both directions
- cooldowns and freezes that hold signals back or have ended, and jobs that are
  stored already
- policies that ended, are to come, are drafts, are in force, are refused and are
  corrected
- exact requests that are open, committed, closed before, held twice or without
  an outcome
- a lost marker, an operator's rebuild, retries on each member, a stream that
  names no listing, and a reset with a blocked stream that leaves both rebuilds
  unfinished
- the daily sweep against the worker's own scheduled runner: nothing assigned, a
  day that is done, a new day, two listings of one product, paused, withdrawn and
  unassigned listings, rounds that wait, a job stored already, every form of the
  stored place, a pass that runs out of time, the incumbent going on
  from its place, and handover both ways

Before the sweep's cutover, time the statement that lists its products on the
target: the assignment view ranks every policy of every listing.

The reaction's cutover still needs the runbook's readiness fingerprint and handback rehearsal, a
census of stored facts for the stalling shapes above, and a check that no stream
is blocked.
