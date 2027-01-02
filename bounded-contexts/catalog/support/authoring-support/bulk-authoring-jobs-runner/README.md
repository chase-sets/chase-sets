# Catalog authoring jobs

The opt-in `native-postgres` feature runs one leased pass of Catalog's durable job
lane `catalog.authoring-bulk-jobs`, on the shared runner's `postgres::lane`:

- Whole jobs change the many records an operator chose. They activate, publish,
  deprecate or archive Dimensions, Fields, Components, Blueprints, Categories, Reference
  Types and Reference Records, and archive Catalog Items. Or they edit Catalog Items:
  their blueprint, a category or their tags. A job queued by an earlier release may name a
  filter instead of its records.
- Jobs in units publish draft Catalog Items, or remove them. Each item is one work unit.

[The API](../catalog-api/README.md) publishes an item and previews an edit, a removal or a
publication of many with the rules here.

This crate selects nothing. A host runs the lane by naming it. It takes the incumbent's
lease, `job:job:catalog.authoring-bulk-jobs.lane-1`, so the two never work at once.

## One pass

A pass takes the lease, claims the lane's row in `platform_scheduled_runners` and then
works for up to five seconds, on one claim after another. Units go before whole jobs. A
claim lasts 120 seconds, as the incumbent's does, and every transaction renews it before
it writes.

- The records of a whole job are found and judged once, before the first of them changes,
  as the incumbent does. They are kept in parts among the lane's work units, under the
  kind `part`: the first has one record and each other one ten. A part, its events, what
  became of its records and the job's progress are one transaction. The last one deletes
  the parts and completes the job.
- An item's event, its unit and its job's progress are one transaction. So is the display
  identity that publishing resolves again. An item whose title is still its own ID is given the
  resolved title and subtitle by a second event, just before the one that publishes it. The
  progress is one more than it was. Only the unit that leaves no other open reads them all, and
  writes what became of every item as the job's result.
- A transaction is tried again, up to eleven times in all while the five seconds last, if
  a stream moved after it was read, a database error may pass or an open request held a
  category.
- A job in units that no unit is left to end is ended by a pass that finds nothing to claim.
  One whose units all ended completes, and says what became of them. One that has fewer
  units than it was asked to change fails with "Catalog authoring bulk job is missing
  enumerated work units." once it is five minutes old.

A pass counts the claims it took, those it was done with and those that ended, and names
the jobs whose claim failed. Logs hold ids and fixed codes only.

## Behavior

Of its records:

- A record whose stream moved is decided again on what the stream says now. A merge adds
  its tags to those the item has by then.
- An item whose row or display identity moved while it was published is read again.
- An edit of a category that an open request holds waits for that request. The wait counts
  the job's attempts. After ten of them the whole job fails with "Durable job retry attempts
  exhausted.": the records of its earlier parts stay changed, those of the part that waited
  do not change, and its later ones are not tried.
- A stream with a gap or whose head is not at its last event, an event this port does not
  know and one too large to store fail their record with "Bulk action failed.", "Bulk edit
  failed.", "Catalog Item publication failed." or "Catalog Item removal failed."

Of its jobs:

- A job that outlasts a pass is parked and goes on in the next one, on the same attempt.
- A job that is picked up again goes on from its last part. The records done before keep
  what became of them, and its progress does not go back.
- A worker that is told to stop gives a whole job back with its attempt refunded, for
  another worker to go on with. It gives a unit back with its attempt counted. A lost lease
  or a lost claim refunds nothing.
- A database error that passes puts the work back for a while: a second at first, and a
  minute at most. A whole job is tried ten times. A unit is tried a hundred times, which
  takes about an hour and a half, and the rest of its job waits for it meanwhile. An error
  that does not pass fails the work at once. The job then says "Catalog authoring bulk job
  failed." and the unit "Catalog authoring bulk work unit failed."
- A unit fails once its claim was lost ten times in a row, as when its work ends the
  worker each time.
- An item whose row nests JSON deeper than this port reads, 127 levels, fails its unit
  with "Catalog authoring bulk work unit failed."
- Progress is saved after the first record and then every ten. A job counts the records it
  names. One with a filter counts as one, except while its records are being changed.
- The parts of a job that failed or was handed back stay until retention removes the job.
  Until then `getWorkUnitSummary`, which counts the lane's units by state, counts them as
  completed.

What a filter finds is every record the incumbent's own query returns for it, in its order.

## Evidence and cutover

`../bulk-authoring-jobs-native-runner-parity.db.test.ts` runs the example binary and the
worker's own runner on two copies of the deployed Catalog schema, for PostgreSQL 18 and
16. It compares the events with their contexts, the stream heads, the display identities,
the category reservations and their terminals in Marketplace, the jobs, their units, what
their readers were told, the commit wakes and every row of every other table. Its cases
include each kind of record in each status, each filter, malformed jobs, jobs out of
attempts, units whose claims were all lost, jobs without units left to do, streams and
identities that move meanwhile, a job over several passes, a stop, a worker that dies, a
claim and a lease taken over, database errors that pass and that do not, and a job handed
over in each direction. Where the two differ on purpose it pins what each stored. Before
each pass it asks what the worker asks before it takes the host, and compares the
answer with what the pass then found.

The Catalog role needs:

- SELECT on `catalog_dimensions`, `catalog_fields`, `catalog_components`,
  `catalog_blueprints`, `catalog_admin_category_list_pages`, `catalog_reference_types`,
  `catalog_reference_records`, `catalog_admin_catalog_item_list_pages`,
  `catalog_admin_catalog_item_detail_pages`, `catalog_items`, `catalog_product_measure_profiles`,
  `catalog_external_product_references`, `catalog_external_catalog_item_references`,
  `catalog_display_templates`, `catalog_item_aliases` and
  `catalog_reference_record_aliases`
- SELECT and UPDATE on `catalog_item_display_identities`, `catalog_authoring_bulk_jobs`
  and `event_owner_stream_reservations`
- SELECT, INSERT, UPDATE and DELETE on `catalog_authoring_bulk_work_units`
- SELECT and INSERT on `catalog_authoring_bulk_job_events` and `event_store_events`, and
  USAGE on the sequence of the events' position
- SELECT, INSERT and UPDATE on `event_store_streams` and `event_owner_stream_invalidations`

The control role needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`. Edits of a category settle the requests that hold it in
Marketplace's database, where the role needs SELECT on `event_configuration_store_identity`
and SELECT and UPDATE on `event_request_terminals`.

Before the cutover:

- Name Marketplace's database with `postgres::contexts::keep`, and Catalog among the
  contexts the host wakes readers for.
- A whole job that the native lane had begun, and the incumbent then takes, is started over
  by the incumbent. Records that were already changed then read as `failed` or `skipped`,
  and an item may be given the same blueprint or tags once more. A job that still has a
  filter runs it again and may find other records than before. So hand the lane back while
  no whole job is open.
