# Support evidence cleanup locator projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`support-evidence-cleanup-locator-projection` (Platform Operations reading its
own streams, subscription
`platform-operations.support-evidence-cleanup-locator-projection`, revision 1,
checkpoint `support-evidence-cleanup-locator-projection:platform-operations:v1`)
under the group lease
`projection-group:platform-operations.support-evidence-cleanup-locator-projection`.
It reads the `support.attachment-operation-` streams. Its tests pin its settings
to Platform Operations' worker-graph contract and `context.json`, and its
statement and replay rules to the incumbent's text. The host serves it as the
`evidence-locator` group, off unless the worker lists it.

The locator finds cleanup candidates. It never authorizes a deletion: the
cleanup process replays the operation itself before it acts. The native cleanup
(`api/evidence-cleanup-runner`) does so with this crate's `operation` module.
An upload decides what it stores with `command`, which appends only what that
replay accepts.

For each of the eleven attachment operation facts, the incumbent
`buildSupportEvidenceCleanupLocatorHandlers` reads the operation's complete
stream again and stores one row in `support_evidence_cleanup_locators` derived
from that history. So does this port, through the shared runner's
`Handler::source_stream`:

- A stream id that does not name a support request and an attachment operation
  writes nothing.
- `src/operation.rs` ports `replayAttachmentOperation`: the manifest and its
  fingerprint, put attempts, reference claims and cleanup claims, with the
  incumbent's exact-key, length and order checks. A history it refuses is
  stored as `invalid-history`, as the incumbent stores it.
- `locate` in `src/lib.rs` ports `deriveSupportEvidenceCleanupLocator`: the
  state, the last event's version and recorded time, and the time from which the
  operation is eligible for cleanup.
- The upsert keeps a stored row whose stream version is higher.

A stored history with a version missing fails the read on both sides and
quarantines the stream.

## Differences from the incumbent

Each of these stalls the group without writing a locator, so it needs a handback
to pass. A stall leaves one `transient` ledger row for the fact:

- A time in a form the port does not evaluate, where the incumbent applies
  JavaScript's `Date.parse`. The commands write ISO times. The parity test
  stalls on `1 Dec 2026` in a reference claim's `submittedAt` and the incumbent
  applies it on handback.
- A stored fact in the stream whose payload is not an object. No command writes
  one. The incumbent also fails the read, but where only the re-read of the
  stream meets that fact it blocks the one stream and other streams continue.
- A stream whose complete re-read takes longer than the shared runner's four
  second source limit. The incumbent has no such limit. The limit covers all
  pages of 500 events, so it needs a stream far longer than the commands write.

## Evidence and cutover

`support-cleanup-locator-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's group runner on separate schemas of one
disposable database. It compares every column of the table, the checkpoint, the
ledger and quarantine through:

- every locator state, the ways into cleanup, histories the incumbent refuses
  and streams the pattern does not name
- handback in both directions with increasing fencing tokens
- a history longer than one read page, whose state depends on both pages
- recovery: a lost marker, an operator rebuild and a stale row that both clear
- a history with a version missing, and the operator's retry of it
- the time stall above, with its handback

The cutover needs a census of stored attachment operation facts for the two
stalls, and the runbook's readiness fingerprint and handback rehearsal like any
other group.
