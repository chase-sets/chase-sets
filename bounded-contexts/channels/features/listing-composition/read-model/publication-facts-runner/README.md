# Channels publication facts projection runner

The opt-in `native-postgres` feature runs one leased pass of any of four
replay-only groups: what Channels knows of other contexts' facts for composing
channel listings, and its own publication state.

| Group | Source | Version | Tables |
| --- | --- | --- | --- |
| `channel-catalog-publication-facts` | Catalog | 2 | item categories, eBay's name for a category's game, external product references, external Catalog item references |
| `channel-inventory-publication-facts` | Inventory | 2 | items, holds, channel stock allocations |
| `channel-marketplace-publication-facts` | Marketplace | 1 | listings, seller availability |
| `channel-owned-publication-state` | Channels | 1 | connections, publication and shipped message settings, mappings, Listing Links, reconciliation runs, publication operations |

It also runs their leased replay-only recovery and the operator's
blocked-stream retry. Each group's settings are checked against Channels'
worker-graph contract and `context.json`, and the statements, bindings and
helpers against the text of `facts-projection.ts` and
`state-projection.ts`. The host serves them as the `channel-catalog`,
`channel-stock`, `channel-listing` and `channel-state` groups, each off unless
the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact from another context becomes the one write of the
incumbent `buildChannelCatalogFactsProjectionHandlers`,
`buildChannelInventoryFactsProjectionHandlers` or
`buildChannelMarketplaceFactsProjectionHandlers`. Each of Channels' own facts
becomes the writes of `buildChannelConnectionFactsProjectionHandlers` or
`buildChannelListingStateProjectionHandlers`: one per mapping candidate, and
for a publication its operation, that operation's binding read back, and the
Listing Link. The plan is `plan` in `src/lib.rs` and `src/state.rs`; the
statements run in `src/postgres.rs`, which sends each value as the text
node-postgres sends.

- Every write is guarded by the fact's stream version, so a replay over the
  kept rows writes nothing older and adds no quantity twice. A proposed mapping
  and a publication operation are kept only when their key is new.
- The subscriptions filter by event type, not by stream prefix.
- A category fact without the `marketplaceFacts` member leaves the category's
  eBay game name as it is. One with it sets the name, or clears it where the
  member holds no text for it.
- A listing's creation or price change may name a price for TCGplayer and for
  eBay. Of those only amounts written like `5.00` are kept, so a listing whose
  amounts nobody can read has none on any channel. A fact that names no prices
  clears the ones named before.
- A Catalog item fact outside a `catalog.item-` stream, a category revision
  outside a `catalog.category-` stream, a null selected option and
  a certification number that is not a non-empty string throw in the
  incumbent and quarantine the stream, as here. So do absent or
  null settings, an absent or null shipped message or outcome, a null mapping
  candidate, a desired state whose sequence is not its
  stream version, and an operation already bound to another desired state.
- The selected option key trims, drops blank pairs and orders by Unicode
  scalar, as `deriveChannelSelectedOptionKey` does.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- An array or object where the incumbent binds a scalar stalls the group
  without writing, the id of a created category included. The incumbent binds
  a text of it: `String`'s for that id, node-postgres's for the others. No
  current producer writes one. Handing the group back to the incumbent passes
  the fact.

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
