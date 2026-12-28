# Inventory import retention

The opt-in `native-postgres` feature exports Inventory's part of the worker's
`durable-jobs.retention` job as tasks for the shared runner's `postgres::tasks`.
They are the incumbent `pruneImportBatchJobRetention`:

- `import-batch-jobs` deletes import jobs that ended more than seven days ago,
  except the kinds with a cleanup of their own.
- `import-commit-jobs` deletes commit jobs of that age once every draft listing
  their batch handed to Marketplace is durably acknowledged.
- `import-staged-inputs` deletes staged inputs older than a day that no queued or
  running job needs, records each in `inventory_import_source_cleanup` and marks
  its uncommitted batch expired.
- `import-ledgers` deletes exports a later one replaced, or that stopped halfway,
  and the facts no export holds any longer.
- `import-connector-shadows` ends the checks a newer export replaced, and deletes
  superseded connector shadows whose check is over, with their job, batch and staged
  input. One that was ended early stays for five minutes, while a worker may still
  hold one of its rows.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default. The host adds the other
contexts' tasks in `deployables/platform-worker/native/src/projections/durable_jobs.rs`.

Outbox rows and Marketplace's receipts are never deleted.

## Differences from the incumbent

- Each task has a transaction of its own and runs the incumbent's statement, or
  both of them for the ledgers and the connector shadows. The incumbent runs one after another without a transaction, and its first failure
  ends the rest. Here a task that fails leaves the others to run.
- The tasks take turns at being first. The incumbent always clears staged inputs
  before connector shadows. Here a superseded shadow may go first, so its input,
  even one older than a day, can be recorded in `inventory_import_source_cleanup`
  as `connector-shadow-superseded` instead of as an expired input. The same rows
  are deleted either way.
- The incumbent logs a warning when its scan of handoffs finds one that is missing
  or contradictory, or does not finish. Here the pass names the task instead, as
  `inventory.import-commit-jobs.held` or `….scan-unfinished`. It does not name the
  batches: read them with `scanInventoryDraftListingHandoffs`.
- The scan stops at the first handoff that holds the commit jobs, and starts no
  page after four seconds. As with the incumbent's limit of 50 pages, an
  unfinished scan holds nothing, because the delete checks each job's own batch.
- The ledger rounds of one pass are one transaction.
- Their ages are measured when each task runs, not once for all of them.

## Evidence and cutover

`deployables/platform-worker/__tests__/native-durable-job-retention-parity.db.test.ts`
runs the whole job against the incumbent on two copies of the contexts' own
schemas and compares every row left.

Before cutover, time each statement on the target. One may take 10 seconds, and
the staged inputs and the commit jobs look up jobs by fields of their payload.

The target role needs SELECT and DELETE on `inventory_import_batch_jobs`,
`inventory_import_batch_job_inputs`, `inventory_import_batches`,
`inventory_import_connector_shadows`, `inventory_switch_runs` and
`inventory_switch_revisions`, UPDATE on all of them but the jobs' own events and
work units, which cascade, SELECT on `inventory_import_batch_rows`,
`inventory_import_draft_listing_outbox` and `inventory_switch_members`, and SELECT
and INSERT on `inventory_import_source_cleanup`.
