# Settlement support hold projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`settlement-support-hold-projection` group (target Settlement, revision 2)
under the group lease
`projection-group:settlement.settlement-support-hold-projection` on the shared
runner's `run_group_fenced`, `recover_group_fenced` and `retry_group_fenced`, in
manifest order:

1. Payments' dispute, fraud and refund facts (checkpoint
   `settlement-support-hold-projection:payments:v1`, order 11)
2. Settlement's `settlement.protection-coverage.settled.v1` and
   `settlement.wallet.ledger-entry-posted` (checkpoint
   `settlement-support-hold-projection:settlement:v1`, order 13)
3. Platform Operations' support request lifecycle (checkpoint
   `settlement-support-hold-projection:platform-operations:v1`, order 80)

Its settings are checked against Settlement's worker-graph contract and
`context.json`, and its handlers against the incumbent's text in
`support-source-projection.ts`. This crate has no worker selection, grant,
readiness, wake, session or serving change.

Each fact becomes the statements of the incumbent
`buildSettlementSupportHoldProjectionHandlers` in `settlement_support_holds`
and `settlement_support_hold_refunds`, in the order it runs them:

- A support request opened upserts its hold, `hold_` plus the id without one
  leading `sup_`. An id that is not a string throws, as `replace` does.
- Escalated, closed and cancelled update the request's hold at the fact's
  time. A resolution keeps the hold only for a full or
  partial refund, a return for refund or an order cancellation; a missing
  resolution throws.
- A fraud warning, a review opened and a dispute upsert one hold per
  seller payout whose `orderId` is in the fact's `orderIds` (JavaScript's
  `Set`, `SameValueZero`), keyed by `fraudHoldSourceId` of the source, order
  and seller. A dispute's source is `providerDisputeId ?? paymentId ?? event
  id`. Missing `orderIds` or `sellerPayouts`, or a null payout, throws.
- A review closed approved and a dispute won release every hold whose source
  id starts with the source's prefix; other closings write nothing. A dispute
  whose `disputeMessage` is `won` too was decided for the seller; any other
  one reading as won is an inquiry that closed.
- After a warning and after a dispute won, each of the fact's orders releases
  the warnings beside a dispute decided for the seller.
- A payment refunded names the refund behind each order's possible wallet
  debit, unless it has no `refundId`. A refund's debit and a coverage
  settlement record that the refund is in the wallet; any other ledger entry
  writes nothing. A remedy released without coverage keeps its refund's id on
  the hold; one without a string `remedyId` throws.
- After each of those, and after a resolution that keeps the hold, the request
  or order releases the holds whose own refund is in the wallet.

Every other bind is a payload member as node-postgres sends it. PostgreSQL's
rejections (a time that is not a time, a missing order) quarantine the stream
on both sides and write nothing. The plan is `plan` in `src/lib.rs`; the
statements run in `src/postgres.rs`.

## Differences from the incumbent

- Recovery is the incumbent's `replay-only` `rebuildProjectionGroup` over all
  three subscriptions: a lost marker on any member, a stale revision or an
  operator's rebuild starts one rebuilding generation and clears every
  checkpoint, ledger and marker; replay rounds run the members in manifest
  order until a round finds all three caught up; that round settles the
  generation once no member has a blocked stream. A blocked stream, or a
  stalling bind the incumbent applied on handback, leaves the rebuild
  unfinished.
- An operator's retry names the member by its checkpoint and retries one of
  its blocked streams, as the incumbent's retry on that subscription does.
- A payload that is not an object stalls the member without writing, as the
  incumbent's page read refuses it itself.
- A member bound or rendered as an array or object stalls the member rather
  than send a different text: node-postgres sends a PostgreSQL array literal
  or the object's `JSON.stringify` text, and a template literal renders an
  array joined by commas or `[object Object]`. This covers a source id, an
  order and a seller rendered into a fraud hold id, a payment and an order
  rendered into a refund's debit, and the orders whose warnings or refunds are
  checked. None of the three sources writes one.
- `orderIds` given as a string stalls the member, where the incumbent builds
  its `Set` from the string's characters. No source writes one.
- A stall in a later member after an earlier member committed its page leaves
  that page, and the replay-only reset makes this harmless at handback.

## Evidence and cutover

`settlement-support-hold-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's group runner on separate schemas of one
disposable database, with Payments, Settlement and Platform Operations facts in
separate source schemas and roles whose positions do not overlap. It compares
every column of both tables as the server renders it, all three checkpoints, the
ledger and quarantine through:

- the support lifecycle with refund and replacement resolutions, a
  cancellation, a doubled `sup_` prefix, an update for an unknown request and
  coverage before its request
- fraud holds per matching payout, payouts whose ids clean to the same source
  id, a review approved later on its stream and a dispute won later
- won disputes releasing a warning that came before or after, and posted
  refunds releasing the hold of their request, remedy, cancelled order or
  coverage, but not another refund's
- handback in both directions
- a Platform Operations stall after Payments and Settlement committed their
  pages
- reads that throw and PostgreSQL's rejections quarantining streams in each
  member, with a deferred later fact on a quarantined stream, and an earlier
  member's blocked streams halting the later members on both sides
- recovery: one member's lost marker resetting and replaying all three against
  the incumbent's `syncProjectionGroup` (rows, checkpoints, ledger, quarantine
  and generation), an operator rebuild against `rebuildProjectionGroup`,
  member retries (still blocked on each member, nothing blocked, a checkpoint
  outside the group) against the incumbent's retry, and a reset with blocked
  streams that leaves the rebuild unfinished

The group is not required during bootstrap. Its cutover still needs the
runbook's readiness fingerprint and handback rehearsal, and a census of stored
facts for array or object members and string `orderIds`, which would stall the
native group.