# Channels fulfillment item facts projection runner

The opt-in `native-postgres` feature runs one leased pass of
`channel-fulfillment-item-facts` (source Inventory, target Channels,
subscription `channels.channel-fulfillment-item-facts` version 1, revision 1,
checkpoint `channel-fulfillment-item-facts:inventory:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Channels' worker-graph contract and `context.json` (whose
manifest subscription the worker builds), and its statement against the
incumbent's handler text. This crate has no worker selection, grant,
readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `inventory.item.created` fact becomes the one insert of
the incumbent `buildFulfillmentItemProjection`: the item, account and
product ids, with `ON CONFLICT (item_id) DO NOTHING`, so an item keeps its
first account and product. The subscription filters to that type, not to a
stream prefix, so a creation on any stream is recorded on both sides.

An id, account or product that is not a string throws
`invalid-fulfillment-item-fact` in the incumbent and quarantines the stream,
and so does this port. Each id is bound as the string itself. The plan is
`plan` in `src/lib.rs`; the write runs in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows, and `DO NOTHING` keeps them.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.

## Evidence and cutover

`channel-fulfillment-item-facts-native-runner-parity.db.test.ts` runs the
example binary against the incumbent on separate schemas of one disposable
database over the same stored Inventory facts. It compares the table, the
checkpoint, the ledger and quarantine through:

- first creations, a repeated creation and a creation over an existing row
- a creation on a foreign stream, blank and non-ASCII ids, and the type filter
- handback in both directions, replay in place and operator rebuild
- throws with their retries, and a replay that stops on blocked streams

The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.
