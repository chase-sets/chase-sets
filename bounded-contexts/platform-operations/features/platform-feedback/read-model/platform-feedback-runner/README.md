# Platform feedback projection runner

The opt-in `native-postgres` feature runs one leased pass of
`experience-platform-feedback-projection` (source and target Platform
Operations, subscription
`platform-operations.experience-platform-feedback-projection` version 1,
revision 1, checkpoint
`experience-platform-feedback-projection:platform-operations:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its tests pin
its settings to Platform Operations' worker-graph contract and
`context.json`, its handler set to the feedback runtime's, and its statements
to the incumbent's text, with a fingerprint of the whole incumbent handler
file. This crate has no worker selection, grant, readiness, wake, session or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the five `experience.platform-feedback.*` facts
becomes the incumbent `buildPlatformFeedbackProjectionHandlers`' one
statement, in the pass's transaction:

1. `submitted` upserts the feedback page as `new`, replacing the submission's
   members on conflict. A second feedback of an account about one thing in a
   workflow writes no row.
2. `prompt-dismissed` upserts the prompt page with its snooze.
3. `reviewed` and `archived` set the status, operator and time.
4. `operator-note-recorded` appends the note unless a note with its id is
   already there.

After the statement, whether or not it matched a row, the fact records the
Operations Attention invalidation that the services'
`publishOperationsAttentionChanges(..., "platform-feedback-unreviewed")`
wrapper adds: one summary patch naming only the source, on
`platform-operations:admin:operations-attention`, through the shared runner's
`realtime::record_with` (the incumbent's `recordRealtimeProjectionPatch`,
its outbox, topic and head statements and wake hint) under the topic's one
policy. The tests pin the wrapper and invalidation files.

The binds are node-postgres's over the payload: strings as themselves,
numbers and booleans through `String`, `undefined` and `null` as SQL NULL.
`JSON.stringify(relatedEntities)` binds NULL when the member is missing and
`null` text when it is null; the note and its match render
`JSON.stringify([{ ... }])`, leaving out undefined members, so a note without
an id matches every non-empty list. Their member order may differ from the
incumbent's, which the `jsonb` columns do not keep.
Numbers render as JavaScript renders doubles. No handler reads through a
nested object, so none throws before its statement. A permanent PostgreSQL
rejection (a NOT NULL column, an unparsable time or number) quarantines the stream, and a transient SQLSTATE retries, as the
incumbent's does. The plan is `plan` in `src/lib.rs`; the statement runs in
`src/postgres.rs`, checked for its placeholder count and for types sent as
text.

The reset is the group's `replay-only`: a recovery replays every fact over
the kept rows, as the incumbent's does. A note already recorded is a no-op on
replay, so a row whose last change was a note ends with `updated_at` at its
last other fact's time, on both sides.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies the fact, or quarantines it when PostgreSQL
refuses the statement:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a scalar bind that is an array or object (node-postgres sends a PostgreSQL
  array literal or `JSON.stringify` text in JavaScript's member order);
- a number beyond the double range (`1e400`) in a fact payload, which does
  not parse.

The feedback commands write none of these. The census before wiring should
look for them.

## Evidence and cutover

`platform-feedback-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column of both tables (times as stored
text), the realtime outbox and topic heads, the ledger and quarantine through every fact type, resubmission,
repeated and id-less notes, handback in both directions, replay-only
recovery, PostgreSQL rejections with their retries, and the stalls. The
native checkpoint is pinned through the receipts; the two sides' checkpoints
are not compared.

The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. Commands depend on these tables, so a native stall or
handback lag delays them, not only reads: review, archive and notes find the
feedback through `getPlatformFeedback`, and the prompt eligibility check
reads the prompt snoozes, so a submission or dismissal the group has not
applied yet is not found or not honored.

The group is `requiredDuringBootstrap` in `context.json`, so once it is
enabled natively the deploy bootstrap's TypeScript seed drain still writes it
under the group lease, as it does for `feed-row`. The cutover has to account
for that drain until bootstrap runs the native pass.
