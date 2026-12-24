# GMV reconciliation

The opt-in `native-postgres` feature runs the worker's
`platform-operations.gmv-reconciliation` job. Each pass records one GMV
Reconciliation Run for the last whole month in UTC: the trades Pricing's daily
rollups hold, the sale credits in Settlement's ledger, their difference, and
whether that lies inside the drift band of `../reconciliation-policy.ts`. A later
pass in the same month records another run.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

## Differences from the incumbent

- The incumbent logs each run with both totals, at warning level when it is a
  `drift-alarm`. The native host logs only that the pass ran. The recorded run
  carries the status, and the admin's operations dashboard shows it.
- The two totals are read one after the other, each within four seconds,
  connecting included. The incumbent reads both at once, with no limit of its own.
  A read that fails or takes longer records nothing, and the next interval's pass
  reads again, as after any failure of the incumbent's. The limit is the host's
  own: PostgreSQL may finish a read the host has given up on.

Both runtimes name the month in UTC and cut Settlement's entries at its edges in
the `TimeZone` of the role that reads them, so a role set to another zone than the
worker's would count other entries. Pricing's rollups hold dates, which no zone moves.

## Evidence and cutover

`../gmv-reconciliation-native-runner-parity.db.test.ts` runs the job against the
incumbent over the same Pricing and Settlement rows, on two copies of the deployed
Platform Operations schema. It compares the runs they record, the row count of
every table and the schedule.

The host binds Platform Operations, Pricing, Settlement and the control plane. The
target role needs INSERT on `platform_operations_gmv_reconciliation_runs`, and the
two contexts' roles need SELECT on `pricing_platform_daily_rollups` and
`settlement_ledger_entry_pages`. The ledger's total scans that whole table, so time
it against the four seconds before the cutover: a total that always takes longer
would never let a run be recorded.
