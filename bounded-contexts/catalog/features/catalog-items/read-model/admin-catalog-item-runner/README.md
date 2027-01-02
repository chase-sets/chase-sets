# Catalog admin catalog item pages runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-admin-catalog-item-projection` (source and target Catalog,
subscription `catalog.catalog-admin-catalog-item-projection` version 1,
revision 1, checkpoint `catalog-admin-catalog-item-projection:catalog:v1`,
streams under `catalog.`), its leased recovery and the operator's
blocked-stream retry. Its settings are checked against Catalog's worker-graph
contract and `context.json`, and its statements against the incumbent's text.
This crate has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact does what
`buildCatalogAdminCatalogItemProjectionHandlers` does, then records the
`catalog:admin:catalog-items` patch keyed by its stream:

1. An item's creation inserts its `catalog_items` parent row unless it has
   one, queues its display identity recompute and refreshes its pages from
   its rows. `aliases-resolved` does the same without the parent row.
2. Every other item fact folds the item's own stream up to that fact
   (`src/history.rs`) and writes the pages from it, so it does not wait for
   `catalog-item-projection`. The facts that can change the item's identity
   queue a recompute first. A removed draft's pages are deleted.
3. A blueprint, category, field or reference record fact finds the items that
   name it (a record also through records related to it, four levels deep),
   queues their recompute and refreshes their pages from their rows. It skips
   an item without a page: that item's creation is still ahead in this
   replay, and queues its recompute and writes its pages. A rebuild meets
   these facts first, while `catalog_items` may already hold every item.
4. A display template fact only queues recomputes: those of its Blueprint's items, or of
   every item when it is for anything else. What it is for is read from the template's own
   stream as of that fact. A revision also queues the items it was for before.

An import stores up to ten facts of one item in a row. Such a run refreshes the pages
once, for its last fact (`Projection::leaves`), because each refresh folds the item's
whole history again. Every fact still queues its recompute. Only the last one records a
patch: each would tell the same topic of the same item, and a screen counts items. A
replay that splits a run elsewhere records the patches its first run left. A
creation, an `aliases-resolved` and the fact before a `metadata-revised` refresh too:
the first two read the item's rows, and a revision can change the language, whose
identity is a row of its own. If a value named a reference record that a later fact of
the run took away, the last version that named it is refreshed as well, because that
record alone could refuse the item.

A refresh resolves each item's display identity (`src/identity.rs`: the best
active template, rendered over the item, its fields and the records they
name, with an accepted English alias in front, whatever language the item is
in; the authoring jobs and the API resolve it there too), stores it in
`catalog_item_display_identities`, and writes the list and detail page rows
(`src/pages.rs`). A page that already holds a later stream version keeps it.
`display-identity-native-parity.fixture.json` holds one set of items,
templates, records and aliases with the identities and hashes both
implementations must produce; `display-identity-native-parity.test.ts` checks
the incumbent against it and `src/tests.rs` this crate. Change them together.
`identity::own` is an item by its own title and subtitle, without a template and
behind the alias it is given, for a promotion that renames an item no template
has shown yet. `postgres::resolve_behind` resolves one item behind an alias its
caller chose, whatever the alias rows say.

A refresh from rows makes two passes, 500 items at a time, in the fact's one
transaction. The first checks every item before anything is written and
collects the records the items name, because the incumbent looks aliases up
once for the whole refresh and an identity's hash depends on them. The second
writes, and leaves the fact to the next pass when another transaction deleted
an item or gave it another record in between. The incumbent carries every item
at once instead.

What needs no other answer is sent together and waited for once: an item's templates,
aliases, names and the first level of the records it names, then each further level of
those, then its three writes with the fact's patch behind them. A fact that leaves its
refresh to the next sends its queue entry alone. PostgreSQL runs them in the
order in which they are sent, which is the incumbent's for the writes, and the first that
fails decides what becomes of the fact.

The group's reset truncates the two page tables and replays every fact, as
its `truncate-owned-tables` strategy does. Identities and recompute work are
not owned tables and stay.

## Waits, quarantine and stalls

- A refresh from a row older than the page it would replace is transient on
  both sides: the group retries until the item projection catches up. The
  runner reports it as a source refusal.
- The incumbent's throws, and PostgreSQL's rejections, quarantine the stream
  on both sides. Examples are a stream outside its kind's prefix, an item
  history with no creation or a null title, an item created without a
  language (its later facts bind NULL), and a related record whose
  relationships hold null.
- A shape no Catalog command writes stalls the group without writing: a
  payload that is not an object, an array text, a record or field id that is
  not a string, and the shapes the item runner stalls on. The incumbent
  applies or refuses each on handback.

## Differences from the incumbent

- `localeCompare` orders field values, references, aliases and missing
  tokens. The worker uses Node's ICU; this crate pins `icu_collator` and its
  data. A Node or crate upgrade that changes the root collation order could
  order these differently, and an alias or missing token order is part of an
  identity's hash. Check the order after either upgrade.
- One pass has 60 seconds. A fact that refreshes very many items must finish
  inside it, so measure the largest blueprint, category, field and record
  before cutover.

## Roles

The target role needs, in Catalog:

- SELECT on `event_store_events`, which the handlers read item and record
  histories from, and on `catalog_blueprints`, `catalog_fields`,
  `catalog_categories`, `catalog_reference_records`,
  `catalog_display_templates`, `catalog_item_aliases`,
  `catalog_reference_record_aliases`, `catalog_external_product_references`
  and `catalog_external_catalog_item_references`;
- SELECT and INSERT on `catalog_items`;
- SELECT, INSERT and UPDATE on `catalog_item_display_identities` and
  `catalog_item_display_identity_recompute_work`;
- SELECT, INSERT, UPDATE, DELETE and TRUNCATE on
  `catalog_admin_catalog_item_list_pages` and
  `catalog_admin_catalog_item_detail_pages`;
- the realtime outbox grants the other Catalog admin runners list, and the
  shared runner's ledger, quarantine and generation grants.

## Evidence and cutover

`catalog-admin-item-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts, with the incumbents of the six projections whose tables
the handlers read on each target. It compares the item rows, both page
tables, the identities, the recompute work without its clock columns, the
outbox and topic heads, the checkpoint, ledger and quarantine. The scenarios
cover an item's lifecycle, pages ahead of the item projection, the transient
wait and its resume, each dependents lookup alone, aliases, template changes,
sub-millisecond times, handback in both directions, truncating replay,
operator rebuild, a refresh of 1,100 items whose aliases are reached in a
different order, unlinked references, repeated option dimensions, throws and rejections with retries that fail and succeed,
the stalls applied on handback, a replay over stalled facts, and runs of one item's
facts: how often each side refreshes, a language change, and a record that is replaced
or refuses the item within the run.

Before wiring, census the stored facts for the stalling shapes above, confirm
that the group has no blocked stream and that its generation is `active`, and
count the items of the largest dependents. Wire it with
`catalog-item-projection` or after it. The handler folds an item's own stream
and the streams of the reference records it names from Catalog's event store, so
the census copies both into its disposable target first. Name `catalog-item`
before this group in the same census.
