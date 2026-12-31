# Support evidence cleanup

The opt-in `native-postgres` feature runs one leased pass of
`support-evidence-operation-cleanup`, the worker job that deletes the files a party
uploaded as evidence for a support case and never submitted. It keeps every file that a case
names, and never looks through the bucket for others.

This crate selects nothing. A worker hands a job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

The files of one upload are one attachment operation. `support_evidence_cleanup_locators`
lists the operations that may be due and decides nothing. Each goes like this:

1. Its whole stream is read. Its files are due when somebody asked for their cleanup, or
   when nothing has happened to them for 24 hours. In that case `cleanup-required` is
   recorded first. They are not due while a case has claimed them, while the outcome of an
   upload is unknown, or within five and a half minutes of the last upload.
2. That its case is about to be read is recorded in `support.evidence-access-<case>`.
   Without that record it is not read.
3. The operation, the case and the binding's receipts are locked and the whole case is
   read. If no evidence in it names one of the files, the claim on them is stored in the
   same transaction. A case comes to name files only through their operation, which refuses
   that once they are claimed.
4. The bucket is asked to delete the files, and then asked for each one. They are recorded
   as deleted only when it answers `NoSuchKey` for every one. After any other answer, or
   none, `cleanup-failed` is recorded and a later pass claims them again.

Whatever cannot be read beyond doubt keeps its files.

## Who may delete

An operator allows it per deployment with `SUPPORT_EVIDENCE_CLEANUP_BINDING_JSON` (the
Support Evidence Cleanup Binding in the [glossary](../../../../GLOSSARY.md)).
`Binding::parse` accepts exactly what the incumbent accepts. The host gives the binding and
the bucket to `postgres::keep` once, and only where the binding allows deletion. Without
them a pass is refused before it connects to anything.

A binding leaves its receipt in `support.evidence-cleanup-binding` before its first
deletion. Once a later revision has left one, the older binding claims nothing more. Every
claim checks that again.

## A pass

- It takes the lease `job:support-evidence-operation-cleanup` and claims the job's row in
  `platform_scheduled_runners`.
- It lists up to 50 operations, those that have been due the longest, behind the place where
  the last pass ended. After a full page, or one that is cut short, it keeps the place of the
  last operation it began in `support_sweep_positions`; at the end of the list the next pass
  starts from the front. So operations that keep failing or that stay do not hold up the
  others. The incumbent keeps its place there too, under the same name.
- None is begun later than 15 seconds into the pass. The bucket has 10 seconds to delete the
  files of one and 10 more to say that they are gone.
- What became of a claim is recorded even when the lease is lost meanwhile, but not over
  what another worker has recorded since.
- `due` counts the operations that are listed, `ran` those whose files are deleted or
  rightly stay, and `acted` those deleted. Every other one is named by its id with one of
  these codes, except one that somebody else moved meanwhile, which the next pass looks at:
  - `operation-unreadable` or `case-unreadable`: its files stay, and somebody has to look.
  - `audit-unavailable`: step 2 failed.
  - `delete-<reason>`, `confirm-<reason>` or `confirm-still-there`: what the bucket made
    of it.
  - `record-refused` or `record-unavailable`: the database refused an event or could not be
    reached. Nothing was deleted.
  - `not-recorded`: what became of its files could not be stored. The pass ends, and a
    later one finds out.
- `binding` stands in place of an id when nothing more may be deleted:
  `binding-receipt-stale` when a later binding has replaced this one, and
  `binding-unavailable` when the receipts cannot be read or say something else of this
  revision.

## Differences from the incumbent

- When its case has recorded anything since it was read, the incumbent leaves an operation
  for the next run. Here the case is read under its lock, so there is nothing to wait for.
- When its binding is replaced during a run, the incumbent counts a conflict for every
  operation that is left. Here the pass ends and says why.
- An operation that is listed though its files are deleted already is `invalid` to the
  incumbent, which logs a warning. Here it needs nothing.
- The incumbent leaves its receipt when its worker starts. Here the first pass does.
- When what became of a claim cannot be stored, the incumbent goes on with the next
  operation. Here the pass ends.
- When no operation of a run can be read or recorded, the incumbent's job fails. Here the
  pass completes and names each of them.
- A pass that ends early goes on behind the last operation it began. The incumbent works its
  whole page.
- The delete carries `Content-MD5`, the incumbent's a CRC32 checksum.
- Files kept on disk, as on a developer's machine, are not supported.

## Evidence and cutover

`support-evidence-cleanup-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's own job, each with its own databases and its own bucket in an S3 stand-in on
this machine that checks every signature. It compares every event, the streams, the list, the
place in it and the files that are left. It covers 106 declarations of a binding, the ways into cleanup,
what keeps a file, 24 ways a bucket can answer, evidence that is submitted while a pass
runs, before and after the claim, bindings that are replaced, a database that refuses
events, missing events, a killed pass, a stolen lease, a lost claim, batches, more operations
that stay than a pass lists, a silent bucket and handover in both directions.

The job binds Platform Operations and the control plane. Their roles need:

- Platform Operations: SELECT on `support_evidence_cleanup_locators`; SELECT, INSERT, UPDATE
  and DELETE on `support_sweep_positions`; SELECT and INSERT on
  `event_store_events`, with USAGE on its sequence; SELECT, INSERT and UPDATE on
  `event_store_streams`;
- the control plane: SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the
  lease grants every group needs.

The host needs the binding, the deployment's instance and implementation, and the bucket the
incumbent uses (`supportEvidenceStorage` in the worker's configuration), over HTTPS and with
its own credentials. The bucket keeps no versions of its objects.

Before cutover, look at the operations and cases that a pass says it cannot read. Their files
stay until somebody does.
