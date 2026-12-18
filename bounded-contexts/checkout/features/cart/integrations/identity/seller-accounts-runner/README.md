# Checkout seller accounts projection runner

The opt-in `native-postgres` feature runs one leased pass of
`checkout-seller-accounts-projection`: its Identity subscription
(checkpoint `checkout-seller-accounts-projection:identity:v2`) and its
Marketplace subscription (`checkout-seller-accounts-projection:marketplace:v2`),
both version 2, revision 2, under the group's one lease and in the incumbent's
order, Identity then Marketplace. Its settings are checked against Checkout's
worker-graph contract and the group in `context.json`, and its statements
against the incumbent's text. This crate has no worker selection, grant,
readiness, wake, recovery, blocked-stream retry or serving change. The group's
`replay-only` reset and the operator's retry stay with the incumbent, on
handback.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each subscribed fact becomes the statements of the incumbent
`buildCheckoutIdentitySellerAccountsProjectionHandlers` or
`buildCheckoutReputationSellerReviewsProjectionHandlers`, with the values
node-postgres would bind, sent as text: a string as itself, a number or boolean
through `String`, undefined and null as NULL. `heldDirections`, which the
incumbent casts to `text[]`, is bound as node-postgres's array literal. The
pure plans are `identity_plan` and `marketplace_plan` in `src/lib.rs`.

A review write then refreshes the subject account's as-seller counters as the
incumbent does: the submitted review's subject; the subject an update, withdrawal
or reveal returned, when it is not empty; or each distinct subject a scoring
disposition or hold update returned, in returned order. Clearing default ship-from addresses stamps the server clock,
as the incumbent does.

Seller slugs and review scoring facts reuse copies of Discovery's slug backend
(`src/slug.rs`, with its golden vectors) and the Discovery market runner's
scoring normalization (`src/scoring.rs`). Moving both onto a shared crate is
a later change.

## Differences from the incumbent

- A payload that is not an object, an array member bound directly (outside
  `heldDirections`) or an object member bound directly stalls the group
  without writing rather than quarantining its stream. The incumbent's page
  read refuses the first itself. It applies the others, the object as
  `JSON.stringify` in its jsonb key order, which this port does not
  reproduce, so the group needs a handback to pass them.
- Every throw the incumbent's handler can reach (a stream id without the
  account prefix, a display name or account id it cannot slug, a missing
  address, a scoring fact it cannot normalize) quarantines the stream, as it
  does. Those checks run before a bind is refused, since the incumbent's
  transaction rolls back whatever it bound first.

## Evidence and cutover

`seller-accounts-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate databases over the same stored facts. It
compares rows, both checkpoints, the application ledger and quarantine; it
covers the handback in both directions, the stalls with the incumbent applying
them on handback, and quarantines with the later member still running. Before
wiring, census the stored Identity and Marketplace payloads for the stalling
shapes above: one such fact stalls the whole group, both subscriptions, until
a handback.
