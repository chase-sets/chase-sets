# Ordering review opportunity projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`ordering-order-review-opportunity-projection` group (target Ordering,
revision 2) under the group lease
`projection-group:ordering.ordering-order-review-opportunity-projection` on
the shared runner's `run_group_fenced`, `recover_group_fenced` and
`retry_group_fenced`, in manifest order:

1. Ordering's order created and cancelled (checkpoint
   `ordering-order-review-opportunity-projection:ordering:v2`, order 69)
2. Fulfillment's shipment created and delivered (checkpoint
   `ordering-order-review-opportunity-projection:fulfillment:v2`, order 71)
3. Platform Operations' support request opened, resolved, cancelled and remedy
   authorized (checkpoint
   `ordering-order-review-opportunity-projection:platform-operations:v2`,
   order 72)
4. Marketplace's review, review hold, review scoring and review opportunity
   facts (checkpoint
   `ordering-order-review-opportunity-projection:marketplace:v2`, order 73)

Its settings are checked against Ordering's worker-graph contract and
`context.json`, its handlers against the incumbent's text in
`reputation-projection.ts` and its validator against
`contracts/event-core/review-opportunity-facts.ts`. This crate has no worker
selection, grant, readiness, wake, session or serving change.

Each fact becomes the statements of the incumbent
`buildOrderingReputationProjectionHandlers`, in the order it runs them, with
the lookups in the pass's transaction between them:

- A review opportunity fact upserts its order's page and nothing else. The
  fact is `isReviewOpportunityChangedV1` ported field by field in the
  validator's order; a valid fact is stored as its JSON text, an invalid one
  as SQL NULL with `valid` false. Its generation is the fact's canonical
  decimal position, or `0`. A missing or empty `orderId` throws.
- A Platform Operations fact with a string `supportRequestId` records the
  request's order when the fact names one, and otherwise reads it back.
- A shipment created records its order; a delivery marks it delivered and
  reads its order back.
- A review submitted records the review once; a later Marketplace fact with a
  `reviewId` and no order reads the review's order back, and a withdrawal
  marks it withdrawn.
- Any fact that ends with an order (a non-empty string) records that source's
  position for the order, keeping the greater.

Every other bind is a payload member as node-postgres sends it. PostgreSQL's
rejections (a time that is not a time, a missing order) quarantine the stream
on both sides and write nothing. The plan is `plan` in `src/lib.rs`; the
statements run in `src/postgres.rs`. The group never writes
`ordering_order_review_eligibility_pages`, which it owns.

## Readers

`getOrderingOrderReviewOpportunity` in `reputation-queries.ts` serves an
order's review opportunity from the pages and source positions. It counts the
opportunity as current only while the group is active at revision 2, all four
checkpoints have recovery markers at or past their positions, the Marketplace
checkpoint has reached the page and no member has a blocked stream. A
quarantine on either side leaves a blocked stream, so the reader answers
unavailable until it is retried. A native stall blocks nothing: the reader
keeps serving the last page as current, as it does while the incumbent lags,
until a handback applies the stalled fact.
`getOrderingOrderDeliverySummary` reads the shipment sources for delivery.
The review source tables are unlogged: a database crash or failover
truncates them and the group's replay-only recovery restores them.

## Differences from the incumbent

- Recovery is the incumbent's `replay-only` `rebuildProjectionGroup` over all
  four subscriptions: a lost marker on any member, a stale revision or an
  operator's rebuild starts one rebuilding generation and clears every
  checkpoint, ledger and marker; replay rounds run the members in manifest
  order until a round finds all four caught up; that round settles the
  generation once no member has a blocked stream. A blocked stream, or a
  stalling bind the incumbent applied on handback, leaves the rebuild
  unfinished. No table is truncated, as the incumbent truncates none.
- An operator's retry names the member by its checkpoint and retries one of
  its blocked streams, as the incumbent's retry on that subscription does.
- A payload that is not an object stalls the member without writing.
- A bound member that is an array or object stalls the member rather than send
  a different text: node-postgres sends a PostgreSQL array literal or the
  object's `JSON.stringify` text. No source writes one.
- A fact time matching the validator's pattern whose `Date.parse` this port does
  not evaluate (an impossible calendar day, hour 24, a minute or second of 60,
  an offset hour of 24 or more, or a year before 1000) stalls the member rather
  than guess validity. Real ISO times are evaluated; Marketplace writes only
  those.
- A stall in a later member after an earlier member committed its page leaves
  that page, and the replay-only reset makes this harmless at handback.

## Evidence and cutover

`review-opportunity-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's group runner on separate schemas of one disposable
database, with Ordering, Fulfillment, Platform Operations and Marketplace facts
in separate source schemas and roles whose positions do not overlap. It
compares every column of the five written tables as the server renders them,
the eligibility page count, all four checkpoints, the ledger and quarantine
through:

- orders with and without a string order, shipments created, delivered and
  unknown, a numeric shipment id, support requests recorded and read back,
  unknown and with a non-string id, a review submitted twice, read back,
  revealed and withdrawn, and an unknown review
- a delivery naming an order for an unknown shipment, which ends with no
  order, and a review submitted with a numeric order read back as its text
- valid opportunity facts advancing only by generation, a valid page cleared
  by a later invalid fact at the higher generation, invalid facts
  (missing fields, a numeric generation, a seven-digit fraction, a revealed
  time without a review, a 257-character order) clearing a page at their own
  generation or zero
- handback in both directions
- a Marketplace stall after the other three members committed their pages
- throws and PostgreSQL's rejections quarantining streams in Marketplace and
  Fulfillment, with a deferred later fact on a quarantined stream, and an
  earlier member's blocked streams halting the later members on both sides
- recovery: one member's lost marker resetting and replaying all four against
  the incumbent's `syncProjectionGroup` (rows, checkpoints, ledger, quarantine
  and generation), an operator rebuild against `rebuildProjectionGroup`,
  member retries (still blocked, nothing blocked, a checkpoint outside the
  group) against the incumbent's retry, and a reset with blocked streams that
  leaves the rebuild unfinished

The group is not required during bootstrap. Its cutover still needs the
runbook's readiness fingerprint and handback rehearsal, and a census of stored
facts for array or object members and non-canonical opportunity times, which
would stall the native group. The target role needs SELECT, INSERT and UPDATE
on the five written tables.
