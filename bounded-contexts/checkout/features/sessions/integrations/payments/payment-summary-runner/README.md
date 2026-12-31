# Checkout payment summary projection runner

The opt-in `native-postgres` feature runs one leased pass of
`checkout.payment-summary-projection` (source Payments, target Checkout,
subscription `checkout.checkout.payment-summary-projection` version 1,
revision 1, checkpoint `checkout.payment-summary-projection:payments:v1`),
its leased truncating reset-and-replay recovery and the operator's
blocked-stream retry. Its settings are checked against Checkout's worker-graph
contract and `context.json`, and its statements against the incumbent's
text. This crate has no worker selection, grant, readiness, wake or serving
change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the six subscribed Payments facts, on any stream (the
subscription has no stream prefix), becomes the statement of the incumbent
`buildCheckoutPaymentSummaryProjectionHandlers`, with the values node-postgres
would bind, sent as text: a string as itself, a number or boolean through
`String`, undefined and null as NULL, and the fact's stream version. A
creation sends its order ids through `JSON.stringify` for the jsonb column, and
the checkout fee, which is NULL for a payment that was not told one.
A status fact takes its time from the first of `capturedAt`, `failedAt`,
`cancelledAt`, `refundedAt` and `disputedAt` that is neither undefined
nor null, whatever the status, and writes nothing when that time (or, for a
refund, the refunded amount) is falsy. The pure plan is `plan` in
`src/lib.rs`.

The reset is the group's `truncate-owned-tables` over
`checkout_payment_summary_pages`, through the shared runner's
`truncate_owned_tables`; a foreign key into the table from outside the group
refuses it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly, stalls the group without writing rather than quarantining its
  stream. The incumbent's page read refuses the first itself. It applies the
  others, the object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.

## Evidence and cutover

`payment-summary-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate databases over the same stored facts. It
compares rows, the ledger and quarantine through creations, each status, the
`??` and falsy rules, handback in both directions, truncate and replay,
operator rebuild, the foreign-key refusal, PostgreSQL rejections and retries,
the stalls, and a partial then a full refund compared numerically at another
scale. Before wiring, census the stored Payments facts for the stalling shapes
above: one such fact stalls the group until a handback. Streams the incumbent
quarantined on refunds before
[#12899](https://github.com/chase-sets/chase-sets/issues/12899) was fixed stay
blocked until an operator retries them; this runner retries them the same way.
