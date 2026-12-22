# Seller compliance sales projection runner

The opt-in `native-postgres` feature runs one leased pass of
`seller-compliance-sales-projection` (target Platform Operations, subscription
`platform-operations.seller-compliance-sales-projection`, revision 1) over its
two members under the group lease
`projection-group:platform-operations.seller-compliance-sales-projection`:

1. Ordering (order 82, checkpoint
   `seller-compliance-sales-projection:ordering:v1`): `ordering.order.created`
   and `ordering.order.cancelled`.
2. Payments (order 83, checkpoint
   `seller-compliance-sales-projection:payments:v1`):
   `payments.payment-captured` and `payments.payment-refunded`.

It also runs the group's replay-only reset-and-replay recovery over the two
subscriptions and the operator's blocked-stream retry on either member. Its
tests pin its settings to Platform Operations' worker-graph contract and
`context.json`, its statements to the incumbent's text, and the incumbent
sources it ports by fingerprint. The host serves it as the
`seller-compliance-sales` group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger and
quarantine. The projection publishes no realtime change. Each fact becomes the
steps the incumbent handler awaits, in its order and in the pass's transaction:

- An order's creation or cancellation locks the order, writes its row in
  `platform_operations_seller_compliance_order_facts` and rebuilds every sale
  of that order from the facts the sale keeps.
- A capture writes one row per order it names in
  `platform_operations_seller_compliance_sales`. When it names its orders
  soundly, it also voids the refund amounts of an order it does not name.
- A refund writes the affected orders' rows from the payment's cumulative
  amounts and caps.

An event no newer than the version its row holds is skipped, so a replay over
the kept rows changes nothing. A sale's change number and change time move only
when one of its facts did.

`src/facts.rs` holds the rules: which defects a capture or refund carries, in
the vocabulary's order; money admitted only when every amount is canonical, the
currency is usd and both sources agree; and the sale's state. Nothing is
inferred for a missing amount. Values are bound as node-postgres sends them,
and text is made from numbers and booleans as JavaScript's `String` does.

## Differences from the incumbent

Each of these stalls the member without writing, so it needs a handback to
pass; the incumbent applies the fact or quarantines it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- an array or object where the incumbent makes text: a line's id, item,
  product, option, total, grading company or grade, or a payout amount;
- a time of `infinity`. The incumbent stores it and then quarantines the next
  fact that reads it back.

The commands behind these facts write none of them. The census before wiring
should look for them in the stored events. A stalled fact that the incumbent
applied does not stall a later replay: its row already holds its version.

## Evidence and cutover

`../seller-compliance-sales-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's group runner on separate schemas of one
disposable database, with each source's facts in its own schema and role at
positions that do not overlap. It compares every column of both tables (a
change number by its place among the rows), the two checkpoints, the ledger and
quarantine through:

- orders with each kind of missing, malformed, mismatched and unusual amount,
  fee and line, then their captures
- every defect of a capture and of a refund, amounts that are not text, and
  captures and orders repeated from another stream
- payments before their orders, refunds before their captures and refunds of an
  order the capture does not name
- several orders in one payment, one order in several payments, cumulative
  refunds and cancellations before and after the capture
- handback in both directions, and the stalls above with theirs
- the handlers' and PostgreSQL's rejections and blocked streams of each member
- recovery: a lost marker, an operator rebuild, member retries and a reset with
  blocked streams

The seller compliance cohort sweep reads these tables, so a stalled member
delays it. The cutover needs the runbook's readiness fingerprint, bootstrap
ordering and handback rehearsal like any other group.
