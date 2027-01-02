# Inventory live export checker

Queues the import check Inventory runs by itself on a TCGplayer Live export that a
seller's paired connector captured, as `ingestConnectorLiveSnapshot` does. The check
shows how the seller's listings resolve against the Catalog and is never applied. It is
a library: Channels' native live export job calls `postgres::check` in a pass of its
own, on the shared runner's `Steps`. It has no lease, checkpoint, schedule or entry
point, and Inventory's import worker still runs what it queues.

The check is queued by one Inventory transaction, under the lock of the seller's
connection:

1. It writes the export's marker and marks the connection's older ones as replaced. An
   export that is older than the newest marker stops here.
2. It stages the export's rows, 100 at a time, with the hashes that prove them, and then
   the batch, its job, the job's first event and one work unit for each row. The batch's
   stored status is `expired`, so no release can commit it. An export whose job is there
   already gets only the work units it lacks. An export of more than 1,000 rows has them
   staged before this transaction, which only makes sure that all are there.
   A row of more than 2,000 columns or 256 KiB is refused by itself: its number and the
   reason are staged, and nothing of what it says.
3. An export Inventory cannot read keeps the reason on its marker. That is an outcome,
   not an error.

More transactions follow, for what the export replaced:

1. Up to 20 of the connection's replaced checks that are over are cleared away, each in a
   transaction of its own: those finished, or ended early at least five minutes ago. When one
   fails, or the time for rows is up, the export stays queued and the rest waits for the next
   export or Inventory's periodic import cleanup.
2. One ends the checks of the connection that are still open. It waits for the row a worker is
   storing, so it holds no marker meanwhile. If the pass stops before it, the next export or
   the periodic import cleanup ends them.

The same export always names the same batch, job and input, so checking it again changes
nothing, and an end that is not confirmed is safe to repeat. The caller says how far into
its pass rows may be staged.

## Large exports

An export of up to 1,000 rows is staged in the transaction that queues its check. One that
is not staged in time leaves nothing, and is checked again.

A larger one is staged before, 1,000 rows at a time, each part in a transaction of its own
under the same lock. When the time is up, `check` says that the export is begun, and the
next call goes on behind the last row that is there. A call stages at least one part, so
every export comes to its check, however large it is and however slow the database.

- Nobody reads a part. The marker, the batch, the job and the work units are written
  together, once every row is there.
- The parts are the input and rows the incumbent writes, and both runtimes skip a row that
  is there. So either can go on with what the other began.
- The hash covers the seller's first active storage location. When that changes before the
  export is queued, or a release stores rows otherwise, this library stages the rows
  again. The incumbent refuses such an input, and checks the connection's next export.
- An export that a newer one replaces before it is queued is not gone on with. Inventory's
  import cleanup removes its input a day after it was begun.

## Grants

The parity spec of the job that calls it grants exactly these, on Inventory:

- SELECT, INSERT, UPDATE and DELETE on `inventory_import_connector_shadows`,
  `inventory_import_batch_job_inputs` and `inventory_import_batch_jobs`.
- SELECT, INSERT and DELETE on `inventory_import_batches`.
- SELECT and INSERT on `inventory_import_batch_job_events`,
  `inventory_import_batch_work_units`, `inventory_import_snapshot_rows` and
  `inventory_import_source_cleanup`.
- SELECT on `inventory_storage_locations`.

## Differences from the incumbent

- The caller hands out a row at a time, and each is read whenever it is needed: once for
  the hash that covers them all, and again when it is stored and given its work unit. So a
  large export is never held whole, neither as rows nor in the form it is stored in.
- A staged input that is there under the export's id with anything else in it is refused
  with one reason. The incumbent has another one for an input of a source it does not
  know.

## Evidence

The unit tests compare the ids, the staged rows with their proofs and the hash over them
with what the incumbent's own functions give for the same rows, and its refusals, unsafe
texts and exact prices one by one. They pin its statements and the functions that are
translated here. Against a database it is proven through its caller, by
`live-export-snapshots-native-runner-parity.db.test.ts` in Channels.
