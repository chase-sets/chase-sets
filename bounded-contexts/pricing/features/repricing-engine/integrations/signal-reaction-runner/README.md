# Pricing repricing signal reaction runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`pricing-repricing-evaluation-reaction` group (target Pricing, revision 1): its
Marketplace subscription (six listing facts, checkpoint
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

- A listing that was created, repriced, capped, published, paused or withdrawn is
  a competing ask that changed. A price the engine itself set is skipped, and so
  is a listing Pricing does not know. The first signal takes the product's round:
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
`Projection::SOURCE_TERMINALS` and `Handler::predicate_write`.

## Grants

- Marketplace source: SELECT on the event store and its position sequence, SELECT
  and UPDATE on `event_request_terminals`, and SELECT on
  `event_configuration_store_identity`. This source role writes, unlike most.
- Pricing source: SELECT on the event store and its position sequence.
- Pricing target: SELECT on `pricing_market_listing_inputs` and
  `platform_policy_documents`; SELECT, INSERT and UPDATE on
  `pricing_repricing_product_round_cooldowns`; SELECT and INSERT on
  `pricing_repricing_evaluation_jobs` and
  `pricing_repricing_evaluation_job_events`; SELECT and UPDATE on
  `event_owner_stream_reservations`; SELECT, INSERT and UPDATE on
  `event_owner_stream_invalidations`; and the group's lease, checkpoint, ledger,
  cascade progress, quarantine, generation and marker tables.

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

Cutover still needs the runbook's readiness fingerprint and handback rehearsal, a
census of stored facts for the stalling shapes above, and a check that no stream
is blocked.
