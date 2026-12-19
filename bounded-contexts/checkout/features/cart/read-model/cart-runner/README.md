# Checkout cart projection runner

The opt-in `native-postgres` feature runs one leased pass of
`checkout.cart-projection` (source and target Checkout, subscription
`checkout.checkout.cart-projection` version 1, revision 1, checkpoint
`checkout.cart-projection:checkout:v1`, streams under `checkout.`), its
leased truncating reset-and-replay recovery and the operator's blocked-stream
retry. Its settings are checked against Checkout's worker-graph contract and
`context.json`, and its statements against the incumbent's text. This crate
has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each cart fact becomes the writes of the incumbent
`buildCheckoutCartProjectionHandlers`, with the values node-postgres would
bind, sent as text: a string as itself, a number or boolean through
`String`, undefined and null as NULL, and the fact's `recordedAt`.

- `line-added` upserts the line page. `selectedOptions` binds its
  `JSON.stringify` when an array, else `[]`; a mode other than exactly
  `locked-listing` is `optimize`; a missing availability is `available`.
  The selected listing snapshot's members are those of an object snapshot
  only, and its capture time is `recordedAt` when JavaScript finds the
  snapshot truthy.
- `line-quantity-set`, `line-fulfillment-set` and `line-removed` read the
  buyer from the `checkout.cart-` stream; another stream is the incumbent's
  `extractIdFromStreamId` throw and quarantines the stream.
- `checked-out` deletes the buyer's lines.
- `claimed-by-account` checks both identities as
  `requireCheckoutCartClaimIdentity` does (exact `anon_` and `acc_` keys
  with no ECMAScript whitespace) and that the source is the stream's owner,
  then inserts the alias and reads it back. A refused identity, or an alias
  another account holds, is the incumbent's throw and quarantines the stream.

The plan is `plan` in `src/lib.rs`. PostgreSQL's rejections (a NOT NULL,
CHECK or type failure) quarantine the stream on both sides.

The reset is the group's `truncate-owned-tables` over both tables, through
the shared runner's `truncate_owned_tables`; a foreign key into either from
outside the group refuses it.

## Inline application

The incumbent API also applies this group inline after a cart command
commits, claiming the fact in the application ledger. That stays with the API.
The native runner passes over a fact the API already applied, as the
incumbent runner does; the parity test checks this. Wiring the runner keeps
the API's inline apply and its ledger claim unchanged.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly, stalls the group without writing rather than quarantining its
  stream. The incumbent's page read refuses the first itself. It applies the
  others, the object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.
- `selectedOptions` members can be in a different order from the
  incumbent's `JSON.stringify`; the jsonb column does not keep member order.

## Evidence and cutover

`cart-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on separate databases over the same stored facts. It compares line
pages, claims, the ledger and quarantine through full and minimal lines,
snapshots, removal, claims, checkout, the stream and type filters, handback in
both directions, an inline application, truncate and replay, operator rebuild,
the foreign-key refusal, the incumbent's throws, PostgreSQL rejections and
retries, and the stalls. Before wiring, census the stored cart facts for the
stalling shapes above: one such fact stalls the group until a handback.
