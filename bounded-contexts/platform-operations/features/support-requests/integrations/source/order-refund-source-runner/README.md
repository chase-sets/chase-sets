# Support order-refund-source projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery step or an operator's
blocked-stream retry of the `support-order-refund-source-projection` group (target Platform
Operations, revision 1). It keeps what a buyer paid for each order and what of it was refunded, from
which Support states a full refund:

| Subscription | Events | Manifest order | Writes |
| --- | --- | --- | --- |
| `support-order-refund-source-projection:ordering:v1` | `ordering.order.created` | 73 | `support_order_refund_sources`: the order's line names, subtotal, sales tax, taxable amount and total |
| `support-order-refund-source-projection:payments:v1` | `payments.payment-created`, `payment-captured`, `payment-refunded` | 74 | `support_order_refund_payments`: what each payment pays for the order, when it was captured and what was refunded so far |

Both run under the lease
`projection-group:platform-operations.support-order-refund-source-projection`. The worker's native
host knows the group as `refund-basis`. Staging and production list it.

An amount that is no non-negative text with up to two decimals is kept as null, and so is one an
older fact lacks. A refund that names no amount for an order leaves what the order has.

## Who reads the rows

`getSupportOrderRefundBasis` in Support's API and `REFUND_BASIS` in the
[support request page runner](../../../read-model/support-request-page-runner/README.md), which the
request deadline sweep uses. Both ask for the rows and their state in one statement, and take the
amounts as unknown before the first replay, during a rebuild, after a crash emptied the rows, and
while the order or its payment is stopped at an event. No projection group reads these tables, so
none has to wait for this one's checkpoints.

## Differences from the incumbent

- Each statement is the incumbent's, bound as node-postgres binds the payload's values, and is
  refused unless PostgreSQL infers the types the incumbent binds.
- An order id, payment id or capture time that is an object or a list stalls that member without
  writing. The incumbent binds it as JSON text and applies it on handback.
- Recovery is the incumbent's replay-only `rebuildProjectionGroup` over both subscriptions. The
  incumbent checks every member's recovery marker before any member runs; native checks each
  member's own when that member starts, so a lost Payments marker refuses the pass after Ordering
  has committed its page. The group recovery then resets both.
- A pass does not itself reset the group when recovery is required or the revision is stale. The
  caller runs a recovery step.
- The 5-second statement and 40-second pass limits match the other native runners.

## Evidence

The unit tests check both subscriptions against the worker-graph contract and the manifest group,
and the payload reads against text pinned from the incumbent's. They do not establish database
parity. The opt-in
[`order-refund-source-native-runner-parity.db.test.ts`](../order-refund-source-native-runner-parity.db.test.ts)
runs the native group pass against the incumbent's group runner and compares rows, what Support
reads from them, checkpoints, the ledger and quarantine across orders, payments, captures and
refunds, handback in both directions, recovery, a rebuild, retries, a member's stall and a later
lease holder's token.

Use only a fresh disposable cluster. Set `SUPPORT_REFUND_RUNNER_URL` to a literal 127.0.0.1
nondefault port, with database and disposable superuser owner both `order_refund_source_runner_parity` and an
independent 64-hex password. Set the database comment externally to `refund-runner-parity:` followed
by the fresh 64-hex `SUPPORT_REFUND_RUNNER_MARKER`. Set `SUPPORT_REFUND_RUNNER_BINARY` to the
absolute path of the `order_refund_source_runner_parity` example built with `native-postgres`, and
`SUPPORT_REFUND_RUNNER_PG_MAJOR` to `16` for the version production runs. Destroy the cluster
afterward.

## Before cutover

- Run the read-only
  [Native Group Census](../../../../../../../.github/workflows/native-group-census.yml) with group
  `refund-basis`. It rebuilds the group from an environment's stored facts into an empty disposable
  target and reports a stall and what is quarantined.
- The group must be active, caught up and without a blocked stream before it is listed.
