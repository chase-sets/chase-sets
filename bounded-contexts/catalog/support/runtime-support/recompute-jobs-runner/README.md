# Catalog recompute jobs

The opt-in `native-postgres` feature runs one leased pass of either of two of
Catalog's scheduled jobs, on the shared runner's `postgres::steps`:

- `catalog.product-measure-sweep` publishes the measures that a changed
  Blueprint, Option or measure profile gives to items that are already
  published.
- `catalog.display-identity-recompute` works out the title and subtitle of the
  items whose words a change may have moved, then the aliases of the items and
  reference records whose aliases changed, and publishes what differs from the
  last published fact.

This crate selects nothing. A worker hands a job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default, and only when the
worker itself has the job: with `CATALOG_DISPLAY_IDENTITY_RECOMPUTE_ENABLED` off
the second one runs nowhere.

A pass takes the lease `job:<name>` and claims the job's row in
`platform_scheduled_runners`, as the worker's own runner does, so while both
workers know the job only one of them runs it in each interval. The worker
starts a pass every minute.

Both jobs read the rows of other projections, so a pass does nothing while one of
those is behind, replaying, blocked, waiting for a rebuild or of an older revision
(`src/postgres/current.rs`). The sweep asks for `catalog-item-projection`,
`catalog-blueprint-projection` and `catalog-dimension-projection`, the other job
for the item, field, display template and alias projections. A pass that waits
counts the projections it waits for and is not a failure.

## Product measures

`catalog_product_measure_sweeps` keeps, for each published Blueprint, a
fingerprint of what its items' measures are made from and how far its items are
checked. A pass takes the first Blueprint whose fingerprint has moved, or one
that finished with failed items an hour ago or earlier, and goes through its
active items in pages of 50, in the order of their ids. An item is settled when
its last publication is complete and has the measures it would get now.
Otherwise the measure resolution runner's `resolve` and `publish` decide its
events from its rows as they are then, and the events are appended at the
version that was read before those rows. An append that loses to another writer
is decided again, three times in all and not after 20 seconds. Any other failure,
such as a statement that ran out of time, is that item's.

An item that cannot be published is counted and named on the Blueprint's row, and
the sweep goes on behind it. A pass begins no page and no item after five
seconds. The place it reached is saved after each page, so the next pass, on
either runtime, goes on from there. Without a profile nothing is checked, or every
item would lose its measures. A profile whose ids or options are stored in another
shape than Catalog writes them in ends the pass before it checks anything, so no
item is published from only some of the profiles.

## Display identities and aliases

A pass chooses up to 50 due items, then asks whether the projections are current,
and claims each item just before it works on it, for five seconds in all. The two
alias queues follow with up to 50 targets and two seconds each. A claim that is
15 minutes old may be taken by another worker.

For one item, one transaction resolves the words from the current rows, holds the
claim, stores the words and refreshes the item's operator pages, appends
`catalog.catalog-item.display-identity-resolved` when buyers have other words, and
closes the claim. The append names the stream version that was read before the
rows. Aliases go the same way: the resolved aliases are replaced and
`aliases-resolved` is appended for each language whose set differs.

An item whose row has not taken its newest change yet, or whose stream moved
during the work, goes back for a minute without using up an attempt, at most 15
times in a row. Any other failure is written to the target's row and tried again
after 1, 2, 4 and up to 256 minutes. A target is named in the pass's result only
when it failed otherwise than it did before.

## Differences from the incumbent

- What belongs to one target commits together or not at all. The incumbent
  stores the resolved words or aliases first and publishes afterwards, so after
  a refused publication it already has the new ones stored. Here they are stored
  by the attempt that publishes them.
- A pass that finds its claim taken has written nothing, so it does not queue
  the target again.
- The facts of one target's languages are appended together.
- Some failures have words of their own: a row or a record that cannot be read,
  a write the database refuses, a stream that moved while a target was worked
  out, and an item whose measures could not be published. The waiting times and
  the counts are the same.
- Ids or options that are stored in another shape than Catalog writes them in are
  refused instead of being turned into text.
- An event of an unknown type in a target's stream is passed over.
- A target whose claim was lost counts among those the pass took.
- Why a pass waits is not written out. The result has the number of projections
  that hold it.

## Limits and grants

A statement may take 30 seconds, a transaction may stand idle for 8, and a pass
ends within 60. The target role needs:

- SELECT on `catalog_items`, `catalog_blueprints`,
  `catalog_dimension_options`, `catalog_product_measure_profiles`,
  `catalog_fields`, `catalog_categories`, `catalog_reference_records`,
  `catalog_display_templates`, `catalog_item_aliases`,
  `catalog_reference_record_aliases`, `catalog_external_product_references`
  and `catalog_external_catalog_item_references`;
- SELECT on `event_subscription_applications`, `event_subscription_checkpoints`,
  `event_projection_recovery_markers`, `event_projection_blocked_streams`,
  `event_projection_group_generations`, `event_projection_group_revisions` and
  the sequence of the events' position;
- SELECT and UPDATE on the three `catalog_*_recompute_work` tables;
- SELECT, INSERT and UPDATE on `catalog_product_measure_sweeps`,
  `catalog_item_display_identities`, `catalog_admin_catalog_item_list_pages`,
  `catalog_admin_catalog_item_detail_pages` and `event_store_streams`;
- SELECT, INSERT, UPDATE and DELETE on `catalog_item_resolved_aliases` and
  `catalog_reference_record_resolved_aliases`;
- SELECT and INSERT on `event_store_events`, and USAGE on its sequence.

The control role needs SELECT, INSERT and UPDATE on `platform_scheduled_runners`
beside the lease grants every group needs.

## Evidence and cutover

`recompute-jobs-native-runner-parity.db.test.ts` runs the example binary and the
incumbent's own runners on separate schemas of one disposable database, and
compares the stored events, the sweeps' places, the queues, the resolved words and
aliases, and the operator pages. It covers a job that one runtime began and the
other went on with, a lost lease, a second worker, a stopped process, a stream
that moves during the work, and an item whose events the database refuses or takes
too long to store. `src/tests/text.rs` pins the incumbent's text.

Before cutover:

- Decide whether operators need the reason a pass waits. The worker's
  `/internal/workers/status` has it for a job that TypeScript runs. The queues'
  own health stays there for both.
- Measure the host's memory while the sweep reads a page of items whose
  publications are in parts. It holds the last publication of 50 items at once.
- Read the size of the queues. A target takes a few round trips, so how many of
  the 50 fit in five seconds depends on the distance to the database.
