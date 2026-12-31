# Inventory import jobs

The opt-in `native-postgres` feature runs one leased pass of the durable job lane
`job:inventory.import-batch-jobs.lane-1`, on the shared runner's
`run_lane_fenced`. The lane works through the files sellers import: it checks each
row, and once its seller asks for that, puts the accepted rows into stock. The
worker's native host runs it when `WORKER_NATIVE_JOBS` lists that name.

A pass goes on until nothing is due or its five seconds are over. Before each job
or unit it delivers one draft listing to Marketplace (`../draft-listing-delivery-runner`),
as the incumbent does. Then it takes the first of these that is due:

1. a unit of a `commit` job, which puts one accepted row into stock
2. a unit of a job that makes a batch (`create`, `create-snapshot-v1` or
   `create-connector-shadow-v1`), which checks one row of the seller's file and
   keeps it with what its seller has to correct
3. a whole job of either kind, which is given one unit for each of its rows

`src/intake.rs` is how a file gets there: the
[Inventory API](../../../inventory-items/api/inventory-api/README.md) runs it when a seller sends one.
`src/csv.rs` reads its rows, `src/conflicts.rs` finds rows of an eBay file that contradict
each other, and every row is kept with the hashes that prove it is the file's.

`src/snapshot.rs` reads the stored file and checks each row against the hash its
intake took. `src/adapters.rs` says what the columns of each source mean, from the
profiles in `src/import_sources.json`. `src/matching.rs`, `src/selection.rs` and `src/validation.rs` decide what
a row comes to, and `src/gate.rs` what its seller's own TCGplayer SKU links say of
it. `src/input.rs` reads the rows a commit was asked for, once for all of its units,
and `src/plan.rs` weighs all of a file's rows for one stock against the entries its
seller has of it: which entry a row changes, or what its seller reads if it can
change none. `src/slab.rs` reads which graded card a row names by its grader and
certificate number. `src/commit.rs` writes what one row does to stock, and
`src/postgres/certificate.rs` takes the certificate of a graded card that comes into
it. `src/cutover.rs` compares a finished Live export with the stock a cutover counted.
`src/postgres/` holds the SQL, and `src/statements.rs` what the
[Inventory API](../../../inventory-items/api/inventory-api/README.md) runs too: it reads a
row by the same rules when its seller corrects it, without this crate's opt-in feature. `src/tests.rs` and `src/tests/` pin the incumbent rules
by the hash of their text.

## What commits together

- **A row that is checked:** the row, its batch's counts, the end of its unit and
  what its job says.
- **A row that is put into stock:** its item's event, its receipts, the message
  that asks for its draft listing, the row and its batch, the end of its unit and
  what its job says. A worker that ends in the middle has changed nothing, and
  another one starts the row again.
- **A row that is refused then:** its status and the reason its seller reads, the
  batch's counts, the end of its unit and what its job says. Nothing of its stock is
  kept, and the other rows go on.
- **A job that is cut:** all of its units. One that lacks some, because its request
  or its worker ended early, is given the rest before it ends.

A row that says it is in stock is not put there again, whatever its unit or its job
says. A repeated row finds its receipt.

## Limits and retries

- A database error, a stream that moved, or a repricing that still holds an item's
  stock leaves the row waiting, at first for a second and later for up to a minute.
  A unit fails on its 100th attempt, or when ten workers in a row lost it. One that
  waits for a repricing never fails. A job that has no units yet is tried ten times.
- While a unit waits, the rest of its job waits with it, and other jobs go on. The
  waiting job spends no attempt on that, and a commit none on being given its units.
- A draft listing that cannot be handed over does not stop the pass.
- An open job whose units have all ended is ended: completed if every row is there,
  and failed otherwise. A Live export that is completed so is compared with the stock a
  cutover counted, as after its last row.

## What is refused

- A commit is refused as a whole, before any of its rows is stocked, if the rows it
  was asked for are not the ones its hash was taken of, if one of them could not be
  counted as stocked in the end, if it has none, if its batch is now another
  seller's, or if it was stored before inputs had a version.
- A row whose item has a history that cannot be read is refused, and the rest of the
  file goes on, also where the list of the seller's stock is up to date. A history
  that is another seller's or another item's fails the commit there.
- A row that adds stock is refused alone where its item would have more than 2,147,483,647.
- A graded card has its certification number in stock on one item of its seller. A row
  that makes an item with a number, or adds to one that has none left, takes the
  certificate in its own transaction. It is refused alone while another item with that
  number is in stock by its own events, or has events that nobody can read. An item
  gets a number only from a row that is stored with a grader and a number, and only if
  that grader is the one its options name.
- Another item whose events are readable but are not one item's history of the
  seller's stock refuses the row too. The incumbent stops the commit there, or goes by
  the total those events come to.
- Where a repricing has the item's stock reserved, a row refused for its certificate
  leaves the reservation as it is. The incumbent settles it first.
- A product schema in a shape that Catalog does not write is refused, also where
  nothing else would have to read it.
- A row whose job ended meanwhile is not stocked.

Each unit counts and stores in one transaction, so its job's progress and its rows say
the same at any time.

## Large files

The native API reads at most 100,000 rows of a file, most often fewer, and leaves a larger one to the
TypeScript API, which takes as many as its size allows. [How a file is
sent](../../../inventory-items/api/inventory-api/README.md#how-a-file-is-sent) names the limits. Cutting a
job and reading what a commit was asked for each take one statement over all of its rows, and a statement has 15 seconds and the pause between two of them 8.

With 50,000 rows, on a busy development machine, the longest statement took 1.9
seconds and the longest pass 6.3. A process that turns to another commit first reads
and checks all of its rows, which took about 2 seconds.

## Database rights

Inventory:

- SELECT on `inventory_import_batch_job_inputs`, `inventory_import_snapshot_rows`,
  `inventory_import_commit_inputs`, `inventory_import_account_sku_mappings`,
  `inventory_catalog_items`, `inventory_catalog_gtins`,
  `inventory_catalog_dimension_options`,
  `inventory_catalog_external_product_references`,
  `inventory_catalog_external_catalog_item_references`,
  `inventory_storage_locations`, `inventory_items` and `inventory_holds`
- SELECT and UPDATE on `inventory_import_batch_jobs`,
  `inventory_import_connector_shadows`, `inventory_switch_cutover_baselines`,
  `inventory_channel_sku_links` and `event_owner_stream_reservations`
- SELECT and INSERT on `inventory_import_batch_job_events` and `event_store_events`,
  and USAGE on the events' position sequence
- SELECT, INSERT and UPDATE on `inventory_import_batch_work_units`,
  `inventory_import_batches`, `inventory_import_batch_rows`,
  `inventory_import_draft_listing_outbox`, `inventory_channel_sku_fences`,
  `inventory_mutation_attempts`, `event_store_streams`,
  `event_owner_stream_invalidations` and `inventory_certificate_holders`

Marketplace, which settles a repricing that has an item's stock reserved: SELECT on
`event_configuration_store_identity`, and SELECT and UPDATE on
`event_request_terminals`. Creating the draft listings takes more there, listed in the
README of Marketplace's `inventory-draft-consumer-runner`.

Control: what every job needs for its lease and its schedule row.

## Evidence

Two parity specs run the example binary against the incumbent's own runner on
separate schemas of one disposable database, on PostgreSQL 18 and 16. Both compare
every column of the jobs, units, job events, batches, rows, receipts, stored events
and stream heads, draft listings, baselines and reservations, except the ids and times
each runtime makes for itself.

- `import-batch-jobs-native-runner-parity.db.test.ts` checks files: every source, what
  each kind of link, SKU, barcode and column says, limits, rows that changed since they
  were read, attempts, claims, leftovers, stops, crashes and a lost lease, handover in
  both directions, database refusals, wakes and the cutover comparison.
- `import-batch-commit-native-runner-parity.db.test.ts` commits them: new stock and its
  grades and costs, stock that is added to, taken from or counted again, several rows
  or entries of one stock, named cards, certificates that another item or another
  row has or that the seller takes at the same time, rows stored with a grader and a
  number, holds, stock the list is behind on, histories that cannot be read, what
  changed since the seller asked, a second commit, repricings, stops, crashes and a
  lost lease in the middle of a row, a cut that crashed or left rows out, handover in
  both directions, database refusals, a count stored at the same time, wakes, and draft
  listings that cannot be handed over.

Before each native pass both ask the question the worker asks (`pendingSql` in
`deployables/platform-worker/src/native-jobs.ts`). It finds something whenever the pass
does, and otherwise only a unit that has to wait or a job without its units.

Neither runs a second lane beside this one. The incumbent can be set to several, and
one of them may work while this lane holds the first one's place.
