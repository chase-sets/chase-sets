# Marketplace account page projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`marketplace-identity-account-projection`: its Identity subscription
(checkpoint `marketplace-identity-account-projection:identity:v1`) and its
Marketplace subscription
(`marketplace-identity-account-projection:marketplace:v3`, stream prefix
`marketplace.review-`), revision 2, under the group's one lease and in the
manifest's order, Identity then Marketplace. Its settings are checked against
`context.json` and its statements against the incumbent's text. This crate has
no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each subscribed fact becomes the statements of the incumbent
`buildMarketplaceAccountProjectionHandlers`, with the values node-postgres
would bind, sent as text: a string as itself, a number or boolean through
`String`, undefined and null as NULL. `heldDirections`, which the incumbent
casts to `text[]`, is bound as node-postgres's array literal. The pure plans are
`identity` and `marketplace` in `src/lib.rs`.

A review write then refreshes the subject account's counters as seller and as
buyer, as the incumbent does: the submitted review's subject; the subject an
update, withdrawal or reveal returned, when it is not empty; or each distinct
subject a scoring disposition or hold update returned, in returned order.

A suspension, reactivation or closure that moves the page's status version then
records the realtime patches of the buyer's submitted offers and their sellers'
Matches, 100 offers at a time, in the same transaction. The offer runner owns
those reads and patches (`emit_buyer_offers`), which are recorded under
`marketplace-offer-projection` at the account's fact, as the incumbent records
them. An older status writes nothing and patches nothing, so a replay over the
kept rows records no patch again.

Review scoring facts are normalized by the shared
`infrastructure/event-core-postgres/native-review-scoring` crate.

## Differences from the incumbent

- Recovery is the incumbent's `replay-only` `rebuildProjectionGroup` over both
  subscriptions (the shared runner's `recover_group_fenced`). It clears no
  table. A blocked stream, or a stalling bind the incumbent applied on handback,
  leaves the rebuild unfinished.
- An operator's retry names the member by its checkpoint and retries one of
  its blocked streams, as the incumbent's retry on that subscription does.
- A payload that is not an object, an array member bound directly (outside
  `heldDirections`) or an object member bound directly stalls the group
  without writing rather than quarantining its stream. The incumbent's page
  read refuses the first itself. It applies the others, the object as
  `JSON.stringify` in its jsonb key order, which this port does not
  reproduce, so the group needs a handback to pass them.
- Every throw the incumbent's handler can reach (a stream id without the
  account prefix, a scoring fact it cannot normalize, an offer whose stored
  options hold a null) quarantines the stream, as it does, and its page rolls
  back with it. Those checks run before a bind is refused, since the incumbent's
  transaction rolls back whatever it bound first.

## Evidence and cutover

`account-page-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts and the same seeded offers. It compares every column of both
tables, every outbox row, topic and head, both checkpoints, the application
ledger and quarantine. It covers badges, each status with a buyer's Matches
removed and returned, more than one page of offers, every review and hold fact,
handback in both directions, the stalls with the incumbent applying them on
handback, and each member's quarantines, with a blocked Identity stream holding
Marketplace at its checkpoint on both sides. It also compares recovery: one member's lost marker, an operator rebuild, member retries (still
blocked, resolved, nothing blocked, a checkpoint outside the group) and a reset
with blocked streams that leaves both rebuilds unfinished.

Before wiring, census the stored Identity and Marketplace payloads for the
stalling shapes above: one such fact stalls the whole group, both
subscriptions, until a handback. Sellers' and buyers' pages, Matches and
checkout read these account pages, so a stall shows an older status and rating.
