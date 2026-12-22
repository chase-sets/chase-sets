# Channels publication facts projection runner

The opt-in `native-postgres` feature runs one leased pass of any of three
replay-only groups that keep what Channels knows of other contexts' facts for
composing channel listings:

| Group | Source | Version | Tables |
| --- | --- | --- | --- |
| `channel-catalog-publication-facts` | Catalog | 1 | item categories, external product references, external Catalog item references |
| `channel-inventory-publication-facts` | Inventory | 2 | items, holds, channel stock allocations |
| `channel-marketplace-publication-facts` | Marketplace | 1 | listings, seller availability |

It also runs their leased replay-only recovery and the operator's
blocked-stream retry. Each group's settings are checked against Channels'
worker-graph contract and `context.json`, and the statements, bindings and
helpers against the text of `facts-projection.ts`. The host serves them as the
`channel-catalog`, `channel-stock` and `channel-listing` groups, each off
unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each stored fact becomes the one write of the incumbent
`buildChannelCatalogFactsProjectionHandlers`,
`buildChannelInventoryFactsProjectionHandlers` or
`buildChannelMarketplaceFactsProjectionHandlers`. The plan is `plan` in
`src/lib.rs`; the write runs in `src/postgres.rs`, which sends each value as
the text node-postgres sends.

- Every write is guarded by the fact's stream version, so a replay over the
  kept rows writes nothing older and adds no quantity twice.
- The subscriptions filter by event type, not by stream prefix.
- A Catalog fact outside a `catalog.item-` stream, a null selected option and
  a certification number that is not a non-empty string throw in the
  incumbent and quarantine the stream, as here.
- The selected option key trims, drops blank pairs and orders by Unicode
  scalar, as `deriveChannelSelectedOptionKey` does.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- An array or object where the incumbent binds a scalar stalls the group
  without writing. The incumbent binds node-postgres's text for one, which no
  current producer writes. Handing the group back to the incumbent passes the
  fact.

## Evidence and cutover

`channel-publication-facts-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored facts. For each group it compares every table, the
checkpoint, the ledger and quarantine through:

- every fact type, with version guards, unknown rows, option normalization,
  members of other types and the type filter
- handback in both directions, replay in place and operator rebuild
- a stall on an uncoerced value that the incumbent takes over
- throws and PostgreSQL rejections with their retries, and a replay that stops
  on blocked streams

The groups are required during bootstrap, so their cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.
