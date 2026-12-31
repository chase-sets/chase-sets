# Session closure recovery

The opt-in `native-postgres` feature runs one leased pass of
`auth.session-closure-recovery`, the worker job that closes what other stores still hold for
sign-ins that have ended. Whoever ends a sign-in stores that and then has each store that
read its key close it. When a store cannot be asked, the sign-in has ended all the same, and
this job asks again.

This crate selects nothing. A worker hands a job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

A key is closed in three steps, and a pass goes on after the last one that is on record:

1. The key is closing (`CLOSING`, or `BLOCKED` once a store could not be asked).
2. Each store that read it accepts nothing of the closing epoch any more, and Auth has its
   `RECEIPT`. No store other than Marketplace can be asked.
3. The next epoch of the key begins (`APPLIED`).

Every step is a transaction under the key's advisory lock and changes nothing when it is
done again, so a pass that dies anywhere is finished by a later one, native or not. The job
appends no event and gives nobody access: a sign-in that has ended stays ended. It leaves
the key of a sign-in that goes on to whoever changes that one.

The steps are those of `driveClosure`, which this crate shares with the
[agent grant revocation recovery](../../../agent-grants/api/revocation-recovery-runner/README.md).

## A pass

- It takes the lease `job:auth.session-closure-recovery` and claims the job's row in
  `platform_scheduled_runners`.
- It walks the keys of Auth's journal in order, 2,000 at a time and up to ten times, as the
  incumbent does. The next pass of the same process goes on from there and begins again
  after the last key.
- It ends at the fifth key it could not close, and starts none later than 20 seconds into
  the pass.
- `due` counts the keys it was to close, `ran` those that are closed and `acted` those it
  closed itself. Every other one it reached is listed by the digest of its key, with one of
  these codes:
  - `closure-pending`: a store that read the key has not closed it yet.
  - `record-refused`: what is stored is not what the incumbent writes. No attempt will get
    further until somebody looks at it.
  - `record-unavailable`: Auth could not be reached, or the key was locked for too long.
- When the lease is lost, or the end of a transaction is not confirmed, the pass ends. The
  transaction it was in is undone or finished as a whole.

## Differences from the incumbent

- A pass ends in time. The incumbent's has no limit besides its keys and failures.
- One that failed is named in the result. The incumbent fails the run, and a run with a
  failure is recorded as completed by neither.
- The incumbent names Auth's store when it has no name yet. A key this job reads was written
  by a store that has one.

## Evidence and cutover

`closure-recovery-native-runner-parity.db.test.ts` runs the example binary against the
incumbent's own job over two copies of Auth's deployed schema and of the journals
Marketplace keeps. It compares every row of the journals, the row count of every table and
how each run is recorded. It covers a stop after each step, keys that cannot be closed, the
fifth failure and the passes after it, keys over two pages, Marketplace out of reach, a
request that closes the same key, a killed pass, a stolen lease, a locked key, and handover
in both directions. It does not cover a pass that runs out of time or of pages.

The job binds Auth as its own context, then Marketplace and the control plane. Their roles
need:

- Auth: SELECT on `event_store_events` and `event_configuration_store_identity`; SELECT and
  INSERT on `event_configuration_guard_history`; and SELECT, INSERT and UPDATE on
  `event_configuration_journal_heads`;
- Marketplace: SELECT on `event_configuration_store_identity`; SELECT and INSERT on
  `event_configuration_guard_history`; and SELECT, INSERT and UPDATE on
  `event_configuration_journal_heads`;
- the control plane: SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the
  lease grants every group needs.

The incumbent's worker keeps the job's lease between its runs, so native passes are
`contended` until that worker has stopped.
