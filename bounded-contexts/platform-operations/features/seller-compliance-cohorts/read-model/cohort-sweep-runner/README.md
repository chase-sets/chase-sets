# Seller compliance cohort sweep

The opt-in `native-postgres` feature runs the worker's
`platform-operations.seller-compliance-cohort-sweep` job. A sweep takes one
instant, one end of the sales and one end of the event store, and evaluates each
seller whose sales, policy or due time moved since the last one, a hundred to a
pass. It records the seller's cohort with its transitions, or why it could not be
evaluated. A pass that is cut short, or taken over by the other runtime, goes on
at the same instant after the last seller recorded.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

## Differences from the incumbent

- A pass that cannot start leaves nothing behind. The incumbent commits the opened
  sweep before it finds the policy history incomplete or the end of the sales
  behind the last sweep's. In the second case, which a rebuild of the sales
  projection causes while the table is empty, it then refuses every later pass
  too, also once the sales are back. The native job goes on once they are.
- A seller's sales are read in one statement rather than in pages, so the
  incumbent's `sales-snapshot` failure, for sales that moved between pages, does
  not occur.
- One seller's evaluation may take ten seconds. One that takes longer is recorded
  as failed, where the incumbent would hold its worker until it was done.
- The incumbent logs a warning with the number of failed sellers. The native host
  logs only that the pass ran; the failures are recorded in their table.
- Two sales of one seller at one instant are ordered by their ids. An id with a
  character other than a letter, a digit, `-` or `_` refuses the pass, but only
  where that order is needed.
- A policy date in a form that nothing here writes refuses the pass, as an
  incomplete history does. So do anomalies that are not a list, for their seller:
  the evaluation is recorded as failed.

## Evidence and cutover

`../cohort-sweep-native-runner-parity.db.test.ts` compares the evaluation of
generated sellers with the incumbent's, and runs the job against it over the same
sales and policy events, on two copies of the deployed schema: the cohorts, the
ledger, the failures, the checkpoint, the row count of every table and the
schedule, with either runtime taking over the other's sweep.

The host binds Platform Operations and the control plane. The target role needs
SELECT on `event_store_events` and its sequence and on
`platform_operations_seller_compliance_sales`; SELECT, INSERT and UPDATE on
`platform_operations_seller_compliance_cohorts` and
`platform_operations_seller_compliance_sweep_checkpoints`; and SELECT and INSERT on
`platform_operations_seller_compliance_cohort_transitions` and
`platform_operations_seller_compliance_evaluation_failures`.

Both runtimes evaluate every seller again whenever the event store has grown, since
the policy's end is the store's. That costs little while no policy is activated.
Before one is, time a full sweep. A page is one pass, a minute apart. The job starts
no new seller after thirty seconds, so a slower page stops early and the next pass
continues it.
