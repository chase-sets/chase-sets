# Checkout payment affordance projection runner

The opt-in `native-postgres` feature runs one leased pass of
`checkout.payment-affordance-projection` (source Payments, target Checkout,
subscription `checkout.checkout.payment-affordance-projection` version 1,
revision 1, checkpoint `checkout.payment-affordance-projection:payments:v1`),
its leased truncating reset-and-replay recovery and the operator's
blocked-stream retry. Its settings are checked against Checkout's worker-graph
contract and `context.json`, and its statements against the incumbent's
text. This crate has no worker selection, grant, readiness, wake or serving
change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `payments.checkout-affordances-published` fact, on any
stream (the subscription has no stream prefix), becomes the writes of the
incumbent `buildCheckoutPaymentAffordanceProjectionHandlers`, with the values
node-postgres would bind, sent as text: a string as itself, a number or
boolean through `String`, undefined and null as NULL, and the fact's stream
version. It upserts the account snapshot and stops when that updates no row
(an older or repeated publication). Otherwise it deletes the account's
instruments and upserts each element of `savedCheckoutInstruments`, in
order. As the incumbent's `for...of` does, a string list visits its
characters, whose instrument members are all undefined. A missing or
non-iterable list, or a null element, is the incumbent's throw and quarantines
the stream; the fact's earlier writes roll back with it. The pure plans are
`account`, `clear`, `instruments` and `instrument` in `src/lib.rs`.

The reset is the group's `truncate-owned-tables` over both tables, through
the shared runner's `truncate_owned_tables`; a foreign key into either from
outside the group refuses it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly, stalls the group without writing rather than quarantining its
  stream. The incumbent's page read refuses the first itself. It applies the
  others, the object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.
- A list the incumbent throws on is checked before any instrument's bind is
  refused, since the throw rolls the fact back whatever an earlier element
  bound. A refused bind in the account snapshot itself stalls before the list
  is read; on handback the incumbent reaches its own outcome.

## Evidence and cutover

`payment-affordance-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate databases over the same stored facts. It
compares snapshots, instruments, the ledger and quarantine through
publication, replacement, clearing, a stale publication from another stream,
handback in both directions, truncate and replay, operator rebuild, the
foreign-key refusal, the incumbent's throws, PostgreSQL rejections and
retries, and the stalls. Before wiring, census the stored publications for the
stalling shapes above: one such fact stalls the group until a handback.
