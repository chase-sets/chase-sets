# Checkout sell list projection runner

The opt-in `native-postgres` feature runs one leased pass of
`checkout.sell-list-projection`: its Checkout subscription (checkpoint
`checkout.sell-list-projection:checkout:v1`, order 1), its Marketplace
subscription (`...:marketplace:v3`, order 23) and its Settlement subscription
(`...:settlement:v1`, order 24), at the group's default revision 1, under the
group's one lease and in the incumbent's order. Its settings are checked
against Checkout's worker-graph contract and the group in `context.json`, and
its statements against the incumbent's text. This crate has no worker
selection, grant, bootstrap, readiness, wake, recovery, blocked-stream retry or
serving change. The group resets by truncating its four tables; the reset and
the operator's retry stay with the incumbent, on handback.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each subscribed fact becomes the statements of the incumbent
`buildCheckoutSellListProjectionHandlers`, with the values node-postgres would
bind, sent as text: a string as itself, a number or boolean through `String`,
undefined and null as NULL, JSON written to a jsonb column as `JSON.stringify`
renders it, and the completed line ids as node-postgres's array literal. The
pure plans are `checkout_plan`, `marketplace_plan` and `settlement` in
`src/lib.rs`.

- An added line with a truthy `offerId` first deletes the seller's other line
  for that offer (or the line's other offer) and upserts on the seller's offer;
  otherwise it upserts on the seller's line.
- A quantity change or removal resolves the seller as
  `resolveSellListSellerAccountId` does: a non-blank string member as given,
  else the stream id after `checkout.sell-list-`; without one it addresses the
  line alone.
- A confirmation records its evidence, deletes the completed lines when there
  are any, and sets each remaining line's quantity. Entries that are not
  objects (and the characters of a string) address no line, so they are skipped.
- An acceptance carrying the offer's fields upserts it, otherwise it updates
  the offer; either way, when it applied, the seller's selected-offer line for
  it is deleted.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound as text
  (including an object inside the completed line ids), stalls the group
  without writing rather than quarantining its stream. The incumbent's page
  read refuses the first itself. It applies the others, an object as
  `JSON.stringify` in its jsonb key order, which this port does not
  reproduce, so the group needs a handback to pass them.
- Every throw the incumbent's handler can reach (a confirmation whose
  `remainingLineQuantities` is not iterable or holds a null) quarantines the
  stream, as it does. That check runs before a bind is refused, since the
  incumbent's transaction rolls back whatever it bound first.

## Evidence and cutover

`sell-list-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate databases over the same stored facts. It compares
rows, the three checkpoints, the application ledger and quarantine; it covers
a handback in both directions, the stalls with the incumbent applying them on
handback, and quarantines with the later members still running. Before
wiring, census the stored Checkout, Marketplace and Settlement payloads for the
stalling shapes above: one such fact stalls the whole group, all three
subscriptions, until a handback.
