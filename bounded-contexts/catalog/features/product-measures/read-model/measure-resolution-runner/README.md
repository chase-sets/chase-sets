# Catalog Product Measure resolution reaction runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`catalog-product-measure-resolution` group (source and target Catalog, revision 1)
on the shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`. It has one
subscription, `catalog.product-measure-resolution`, with checkpoint
`catalog-product-measure-resolution:catalog:v2` and lease
`projection-group:catalog.catalog-product-measure-resolution`. The native host
registers the group as `measure-publish`, off unless a worker selects it. This crate
has no grant, readiness, session or serving change.

When a Catalog Item is published, a Category is assigned to it or removed from it,
or one of its Field values is set or cleared, the reaction resolves the measures of
every Product its Blueprint allows and whose Options all apply. Each Product takes
the snapshot of the first active Product Measure Profile it matches (status
`active`, or `active-by-field` for one that matches Field values), by precedence
and then key. The reaction appends
the result to
`catalog.product-measures-<item>` unless the stream's latest complete publication
already says the same. A result past 1,000,000 bytes is refused. Earlier releases
appended one past 64,512 bytes in parts, followed by a completion that counts and
digests them, and those publications stay readable.

The append, the stream head and the fact's ledger row commit together, and the
checkpoint is saved right after. A crash between the two repeats nothing, because the
ledger row says that the fact was applied. Each append sends the commit wake for Catalog
when the host names that context. The reaction writes no table of its own.

## Waits

The rows it reads belong to other writers, so a fact first waits until:

- `catalog-item-projection` has applied it
- the item's Blueprint is projected past draft
- a Product Measure Profile exists

It does not wait for `catalog-dimension-projection`, which writes when an Option
applies. When a fact is resolved before that projection has applied a change, the
sweep below publishes the item again. The same holds for a fact resolved while that
projection or `catalog-blueprint-projection` is rebuilt, when its rows are missing or
older: once the rebuild has ended, the sweep checks every item of the Blueprints it can
concern, and once more after two minutes for a pass of this runner that was still open.
A longer `pass_timeout` than those two minutes would need a longer wait there.

A wait is transient: the open transaction rolls back, the facts before the one that waits
are applied again without it, and the pass ends with `waiting`. The next one tries that
fact again within five polls. What earlier transactions of the page published stands. A
wait quarantines nothing, and it holds every later fact of the group, as the incumbent's
does. An item that was removed, is not active or has no Blueprint needs no
publication and does not wait for the last two.

A fact takes one round trip to learn whether it has to wait and what its item is, and an
active item one more for its stream, its rows again and the profiles, in that order. In each
transaction the first of either has one more in front of it, which prepares its statements,
and a publication has one for those of the append.

Catalog's `catalog.product-measure-sweep` job publishes on the same streams. So the rows to resolve are read after the item's
stream: a publication the job makes from newer rows in between fails the append, and
the next pass decides the fact again.

## Grants

- Catalog source: SELECT on the event store and its position sequence.
- Catalog target: SELECT on `catalog_items`, `catalog_blueprints`,
  `catalog_dimension_options` and `catalog_product_measure_profiles`; SELECT and
  INSERT on `event_store_events`; SELECT, INSERT and UPDATE on `event_store_streams`; USAGE on
  `event_store_events_global_position_seq`; and the group's lease, checkpoint,
  ledger, cascade progress, quarantine, generation and marker tables.

## Differences from the incumbent

- A ledger row lists the positions of the events its fact appended. The incumbent
  publishes straight on its event store, which leaves its rows' lists empty. A read
  that waits for a command's reactions also waits for the projections of the listed
  events. No route names this reaction as something to wait for.
- Dimension, Option or Category ids stored as lists or objects, and a profile
  snapshot that is neither an object nor null, stall the group without writing. The
  incumbent coerces them. Where the same item's rules also make the incumbent throw,
  both quarantine it.
- A source payload that is not an object stalls the group, as the incumbent's page
  read refuses it itself.
- When another writer publishes the item first, the open transaction rolls back and the fact is
  decided again. The incumbent does the same.

## Replay

A replay resolves each item from the rows as they are now, and appends only where
the latest publication differs. An item whose Blueprint, Options, Categories or
matching profiles changed since its last publication is therefore published again. A replay
over current publications appends nothing.

## Evidence and cutover

`product-measure-resolution-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription on separate schemas of one disposable
database. It compares the appended events, stream heads, commit wakes, ledger,
quarantine and the row count of every table through:

- Blueprints with conditional, optional and no Dimensions, and profiles that differ
  by status, precedence, Blueprint, Category, Field value and Option
- items that need no publication, and each wait with its resolution
- publications an earlier release stored in parts, one left unfinished, one whose
  parts the contract refuses, and a large one in a single event
- handback in both directions with increasing fencing tokens
- replays, an operator's rebuild, a stream that moves under the publication, and a
  failure after the append
- the stalling shapes, applied by the incumbent on handback
- 120 generated Blueprints, items and profiles
- Options that apply only with certain others, set and lifted, over 60 more
  generated Blueprints
- throws, with retries before and after their cause is corrected

Cutover still needs the runbook's readiness fingerprint and handback rehearsal, a
census of stored items, Blueprints, Options, profiles and publications for the
stalling shapes above, and a check that no stream is blocked. The census must name
the `dimension` group before this one, or it finds no Option that applies
conditionally. A large Blueprint's publication must fit the group's 40-second pass limit.
