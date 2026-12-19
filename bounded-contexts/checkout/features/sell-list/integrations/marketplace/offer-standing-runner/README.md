# Checkout offer-standing projection runner

The opt-in `native-postgres` feature runs one leased pass of
`checkout.offer-standing-projection` (source Marketplace, target Checkout,
subscription `checkout.offer-standing-projection` version 1, revision 1,
checkpoint `checkout.offer-standing-projection:marketplace:v1`), its leased
truncating reset-and-replay recovery and the operator's blocked-stream retry.
Its settings are checked against Checkout's worker-graph contract and
`context.json`, and its statement against the incumbent's text. This crate
has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `marketplace.seller-listing-availability.offers-disabled`
or `offers-enabled` fact, on any stream (the subscription has no stream
prefix), becomes the incumbent `buildCheckoutBuyerOfferStandingHandlers`
upsert into `checkout_buyer_offer_standing`: offers away for disabled, back
for enabled, guarded by the fact's stream version so an older or repeated
version leaves the row. The values are those node-postgres would bind, sent as
text: `accountId` as itself when a string, through `String` when a number
or boolean, NULL when undefined or null; the away flag; and the fact's stream
version. A NULL account or a stream version past the integer range is
PostgreSQL's rejection on both sides and quarantines the stream. The pure
plan is `standing` in `src/lib.rs`.

The reset is the group's `truncate-owned-tables` over its one table, through
the shared runner's `truncate_owned_tables`; a foreign key into it from
outside the group refuses it.

Discovery's own offer-standing group consumes the same facts into its own
table and realtime patches; this runner neither reads nor writes that group.

## Differences from the incumbent

- A payload that is not an object, or an `accountId` array or object, stalls
  the group without writing rather than quarantining its stream. The
  incumbent's page read refuses the first itself. It applies the others, the
  array as a PostgreSQL array literal and the object as `JSON.stringify` in
  its jsonb key order, which this port does not reproduce, so the group needs
  a handback to pass them.

## Evidence and cutover

`offer-standing-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate databases over the same stored facts. It
compares standing, the ledger and quarantine through transitions, a stale
version from another stream, number and boolean accounts, handback in both
directions, truncate and replay, operator rebuild, the foreign-key refusal,
PostgreSQL rejections and retries, and the stalls. Before wiring, census the
stored availability facts for the stalling shapes above: one such fact stalls
the group until a handback.
