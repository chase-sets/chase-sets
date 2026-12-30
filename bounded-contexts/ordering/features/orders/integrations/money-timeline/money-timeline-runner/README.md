# Ordering money timeline projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`ordering-order-money-timeline-projection` group (target Ordering, revision 1)
under the group lease
`projection-group:ordering.ordering-order-money-timeline-projection` on the
shared runner's `run_group_fenced`, `recover_group_fenced` and
`retry_group_fenced`, in manifest order:

1. Payments' refund facts (checkpoint
   `ordering-order-money-timeline-projection:payments:v1`, order 74)
2. Platform Operations' support request lifecycle (checkpoint
   `ordering-order-money-timeline-projection:platform-operations:v1`, order 75)
3. Settlement's `settlement.protection-coverage.settled.v1` (checkpoint
   `ordering-order-money-timeline-projection:settlement:v1`, order 76)

Its settings are checked against Ordering's worker-graph contract and
`context.json`, and its handlers against the incumbent's text in
`money-timeline-projection.ts`. This crate has no worker selection, grant,
readiness, wake, session or serving change.

Each fact becomes the statements of the incumbent
`buildOrderingMoneyTimelineProjectionHandlers`, in the order it runs them:

- A refund request upserts one `ordering_order_refund_timeline_pages` row per
  order in `orderIds`, in order. The amount is bound only when the request
  names exactly one order. Missing `orderIds`, or a value that is not
  iterable, throws.
- A refund issued or failed updates every row of the refund at the fact's
  time.
- A payment refunded upserts one `ordering_order_refund_totals` row per entry
  of `refundedOrderAmounts ?? orderRefundAmounts ?? []`, keeping the latest
  `refunded_at`. A null entry throws; any other entry that is not an object
  binds a NULL order, which PostgreSQL rejects.
- A support request opened upserts its `ordering_order_support_money_pages`
  row with an active hold. A resolution keeps the hold only for a full or
  partial refund, a return for refund or an order cancellation; a missing
  resolution throws. Closing releases a non-refund hold; cancelling releases
  any hold.
- What support decided on a disputed return replaces the refund's amount when it
  names one. A decision against a refund makes it zero and releases the hold.
- A coverage settlement upserts the request's
  `ordering_order_hold_reconciliations` row, keeping the latest time.
- The currency is `String(currencyCode ?? "USD").trim().toUpperCase() ||
  "USD"`, read once per row.

Every other bind is a payload member as node-postgres sends it. PostgreSQL's
rejections (a time that is not a time, an amount that is not a number, a
missing key) quarantine the stream on both sides and write nothing. The plan is
`plan` in `src/lib.rs`; the statements run in `src/postgres.rs`.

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
- A member bound as an array or object stalls the member rather than send a
  different text: node-postgres sends a PostgreSQL array literal or the
  object's `JSON.stringify` text, which a text column stores and a numeric or
  time column rejects. None of the three sources writes one.
- `orderIds` or a refunded amount list given as a non-empty string stalls the
  member, where the incumbent iterates its characters. No source writes one.
  A null refunded amount entry anywhere in the list quarantines the stream
  before any stall, as the incumbent's throw or an earlier rejection does.
- A currency code that is an array or object, or whose trimmed text is not
  ASCII, stalls the member: only ASCII case mapping is ported. Payments writes
  ISO currency codes.
- A stall in a later member after an earlier member committed its page leaves
  that page, and the replay-only reset makes this harmless at handback.

A stalled member serves its last committed pages, so the buyer and seller
money timeline can lag the refund and support facts until the incumbent takes
the group back.

## Evidence and cutover

`money-timeline-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's group runner on separate schemas of one disposable
database, with Payments, Platform Operations and Settlement facts in separate
source schemas and roles whose positions do not overlap. It compares every
column of the four tables as the server renders them, all three checkpoints,
the ledger and quarantine through:

- refund requests for one order and for two, issued and failed later on their
  streams, an issue for an unknown refund, cumulative totals from either list
  with an older total ignored, and currencies trimmed, upper-cased and
  defaulted, including JavaScript-only whitespace
- support requests resolved with a refund and a replacement, a cancellation, a
  string resolution, an update for an unknown request and reconciliations
  before their request with an older one ignored
- handback in both directions
- a Settlement stall after Payments and Platform Operations committed their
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
facts for array or object members, string lists and non-ASCII currency codes,
which would stall the native group.
