# Checkout session projection runner

The opt-in `native-postgres` feature runs one leased pass of
`checkout.session-projection` (source and target Checkout, subscription
`checkout.checkout.session-projection` version 1, revision 1, checkpoint
`checkout.session-projection:checkout:v1`, streams under
`checkout.session-`, a checkpoint after every fact), its leased truncating
reset-and-replay recovery and the operator's blocked-stream retry. Its
settings are checked against Checkout's worker-graph contract, `context.json`
and the API's handler set, and its statements against the incumbent's text.
This crate has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each session fact becomes the write of the incumbent
`buildCheckoutSessionProjectionHandlers`, with the values node-postgres
would bind, sent as text: a string as itself, a number or boolean through
`String`, undefined and null as NULL, JSON written to a jsonb column as
`JSON.stringify` renders it, and the released reservation ids as
node-postgres's array literal. The handlers read only the payload's own
timestamps, never the fact's timing.

- `started` upserts the page. The preview, readiness and handoff snapshots
  bind `JSON.stringify(value ?? null)`, so an absent one is JSON `null`;
  `lines` binds `[]` unless an array; any goal but exactly
  `fewest-shipments` is `lowest-total`.
- `shipping-address-set` reads the address id only from an object address
  and binds `JSON.stringify(shippingAddress)`, which is SQL NULL when the
  member is absent and JSON `null` when it is null.
- `authenticity-check-opt-in-selected` binds the object of its three
  members, leaving out an absent one as `JSON.stringify` does.
- `orders-created` binds `JSON.stringify(orderIds)`; an absent list is SQL
  NULL, which the column refuses.
- `cancelled` releases only the string ids of an array.

The plan is `plan` in `src/lib.rs`. The incumbent's handlers reach no throw
of their own; PostgreSQL's rejections (a NOT NULL or type failure) quarantine
the stream on both sides.

The reset is the group's `truncate-owned-tables` over its one table, through
the shared runner's `truncate_owned_tables`; a foreign key into it from
outside the group refuses it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.
- JSON written to jsonb can list object members in a different order from
  the incumbent's `JSON.stringify`; the jsonb column does not keep member
  order.

## Evidence and cutover

`session-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate databases over the same stored facts. It compares
the session pages, the checkpoint, the ledger and quarantine through every
handler, handback in both directions, truncate and replay, operator rebuild,
PostgreSQL rejections and retries, and the stalls. Before wiring, census the
stored session facts for the stalling shapes above: one such fact stalls the
group until a handback.
