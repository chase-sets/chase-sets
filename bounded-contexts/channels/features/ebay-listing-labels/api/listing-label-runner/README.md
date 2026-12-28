# eBay listing labels

The opt-in `native-postgres` feature runs one pass of `channels.ebay-listing-labels`, the worker
job that gives a seller's eBay listings custom labels (SKUs), so that each is tied to their stock
here. It takes up the seller's run that has waited longest: the list of listings that can get a
label, the labels the seller confirmed, or the file eBay already has. When no run is due, it
reads a seller's listings back to see which sent labels they show. The worker asks
`ebayListingLabelsWaitingSql` every second and runs a pass only when that finds something.

This crate selects nothing. The worker's native host runs the job when `WORKER_NATIVE_JOBS`
lists it, which is empty by default. Before the first pass the host calls
`chase_sets_channels_ebay::keep` with the eBay application and the credential keyring, and
`enable` with whether sellers may ask for labels (`EBAY_LISTING_LABELS_ENABLED`). While they may
not, no list is read for a seller and nothing is sent. Files and labels already sent are still
followed to the end, and a look at those labels still reads the seller's listings back. The host
also names the database of `inventory` (`FURTHER`), which says whether a seller is switching
over. It and the TypeScript worker hold the same job lease and schedule row, so they never run it
at the same time.

## A pass

No transaction is open while eBay is asked. A run is claimed for 180 seconds, and again with
every page it keeps. Every change of a run asks that this pass still holds it.

1. For a list, the pass reads the seller's inventory, offers and listings, compares them with
   the stock here and stores what the seller can choose from.
2. For confirmed labels, it reads all of that again. A listing that changed since the seller
   looked is left out and recorded as `changed`. The others go to eBay in one file: the pass
   makes a task, stores its id, looks once more at the connection, the holds and the age of the
   confirmation, stores that the labels are on their way, and uploads the file.
3. For a file eBay has, it asks for the task's status and then for the result file, and records
   eBay's answer for each label. A message is kept up to 300 UTF-16 units, and half a
   character at its end becomes a replacement character.
4. A look reads the seller's listings back and records which labels they show.

`due` counts the run or the look taken up, `ran` those that no database failure stopped, and
`acted` those that came to something. A pass in which one failed is not recorded as completed.

## When a pass ends early

- A list that was cut off goes on from the last page it kept. It is tried four times without
  getting further, and for at most 15 minutes.
- A file is uploaded only after the commit that says so is confirmed, and at most once. Where
  the answer is lost, the worker dies or the commit is in doubt, later passes only ask eBay what
  became of the task. If eBay never says, the labels end as `unknown` and the looks at the
  listings tell.
- A task without a file does nothing at eBay, so a pass that ended before the upload is followed
  by one that makes a new task.
- A confirmation that could not be sent within an hour ends as `not-sent`.
- What eBay was told is recorded even where the worker lost the job's lease meanwhile. Nothing
  else is written without the lease.

## What differs from the incumbent

- Without an application the job is not due.
- A pass ends by 70 seconds and a statement after five, because the host gives no pass longer
  than 75. Every time below counts from the start of the pass, and the incumbent has no such
  end. Listings are read until 60 seconds, as in the incumbent.
- Confirmed labels are sent by the pass that read the listings again until it is 20 seconds old.
  Otherwise the next pass sends them, by the same reading, and no try counts. A reading older
  than five minutes is made again, so where passes wait long for their turn, a seller can use
  more of their 12 reads a day than on TypeScript.
- No upload starts after 45 seconds. The run is then due again after two minutes, as while a
  hold stands. eBay is asked about a file until 65.
- What belongs to a connection that ended, and results older than 90 days, are forgotten by
  every pass. The incumbent does so every ten minutes. The worker's question also asks for a
  pass for that alone, in the first five seconds of every ten minutes.
- A look is counted, its labels are settled and its reservation is given back in one
  transaction.
- What a list read is kept with another digest of the seller's inventory, so a list that one
  runtime began and the other goes on with is read from the beginning.
- Where what was kept of a list cannot be parsed, the run is tried again every 20 seconds and
  ends as `incomplete` at the fourth try. The incumbent waits 180 seconds each time and ends it
  the same way at the fifth.
- A confirmed run with a stored choice of a type the pass cannot read ends as `incomplete`
  before anything is sent for it, and the seller can ask for a new list. The incumbent reads
  each member of a choice only where it uses it.
- The policy that holds changes back is read each time it is asked. The incumbent may go by one
  it read up to a second before.
- A host with a commit wake context is told of this job's Channels events. The incumbent tells
  nobody.
- What the job logs are lines that begin with `[channels]`. They name the connection and the
  task, and give eBay's status and error numbers, never its text.
- Requests to eBay have the incumbent's method, address, credentials and body, without the
  headers Node adds. They use no proxy and follow no redirect.

## Evidence and cutover

`../ebay-listing-labels-native-runner-parity.db.test.ts` runs the job against the incumbent, each
over its own copy of the deployed Channels and Inventory schemas, with one stand-in for eBay on
the same machine. After each pass it compares the requests eBay got, the uploaded files, the rows
and events written, the schedule and the commit wakes. It covers which listings can get a label,
changes made after the seller confirmed, holds, eBay's failures at every step, its result files,
damaged rows and the looks at the listings. For the native job alone it ends the process around
the upload, takes its lease and its run away, cuts its sessions, locks its rows for longer than a
statement waits, spoils the progress it kept and keeps eBay silent. It also hands a list from one
runtime to the other halfway, and runs both at once over the same databases.

The Channels role needs:

- SELECT on every table of Channels;
- UPDATE on `platform_policy_documents`, `channel_connections`,
  `channels_ebay_seller_bindings`, `channels_inventory_item_facts` and
  `channels_listing_publication_facts`, which are only locked;
- UPDATE and DELETE on `channels_ebay_label_runs`;
- INSERT, UPDATE and DELETE on `channels_ebay_listing_labels`;
- INSERT and UPDATE on `channels_ebay_listing_census_reservations`,
  `channel_connection_health`, `channel_connection_attention` and `event_store_streams`;
- INSERT on `event_store_events`, and USAGE on `event_store_events_global_position_seq`.

The Inventory role needs SELECT on `inventory_switch_cutover_baselines`. The control plane role
needs SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
`platform_control_lease_fencing_tokens`, and SELECT, INSERT and UPDATE on
`platform_scheduled_runners`.

Before the cutover, confirm that the worker's pods reach eBay directly, and that the host has
the application, keyring and environment the TypeScript worker has. Runs that are due for an
active Connection of the other eBay environment make the worker start an empty pass every
second, so look for such rows in `channels_ebay_label_runs` and `channels_ebay_listing_labels`
first.
