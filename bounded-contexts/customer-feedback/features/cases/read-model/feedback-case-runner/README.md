# Customer Feedback case projection runner

The opt-in `native-postgres` feature runs one leased pass of
`customer-feedback-feedback-case-projection` (source and target Customer
Feedback, subscription
`customer-feedback.customer-feedback-feedback-case-projection` version 1,
revision 1, checkpoint
`customer-feedback-feedback-case-projection:customer-feedback:v1`), its
leased truncating reset and replay and the operator's blocked-stream retry.
Its tests pin its settings to Customer Feedback's worker-graph contract and
`context.json`, its handler set to the case runtime's, and its statements to
the incumbent's text, with a fingerprint of the whole incumbent handler file. This crate
has no worker selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the nineteen `customer-feedback.case.*` facts becomes
the incumbent `buildFeedbackCaseProjectionHandlers`' two statements, in the
pass's transaction and in its order:

1. The current state: `opened` inserts the case row from the fact's source
   response and consent (a replay of it only moves `updated_at` and
   `last_stream_version`); every other type is the incumbent `update` over
   `customer_feedback_feedback_cases`, guarded by `last_stream_version`.
2. The timeline row for the fact's stream version, kept on conflict.

The binds are node-postgres's over the passthrough payload: strings as
themselves, numbers and booleans through `String`, `undefined` and `null` as
SQL NULL. The incumbent's own expressions are reproduced as JavaScript
evaluates them:

- `recipientAccountId ? "pending" : "no-recipient"` and the same over
  `ownerId` use JavaScript truthiness;
- `channel ?? "web"`, `templateVersion ?? 1` and `?? null` replace only
  `null` and `undefined`;
- `JSON.stringify([workItem])` renders a missing work item as `[null]`;
- `workItemIdentity` keeps the work item's `kind` and `reference`, leaving
  out the undefined ones, so a primitive work item unlinks every item (`{}`);
- the timeline stores `JSON.stringify(event.data)`, numbers as JavaScript
  renders doubles;
- `updated_at` and the timeline's `recorded_at` are the fact's
  `event.timing.recordedAt` text; the stream version is the fact's.

A read through a missing or `null` nested object (`sourceResponse`,
`sourceResponse.surveyVersion` or `consent` on `opened`, `workItem` on
`work-item-unlinked`) throws in the incumbent and quarantines the stream on
both sides; any other value reads each member as `undefined`. A permanent
PostgreSQL rejection (a check constraint, a NOT NULL column, an unparsable
time or number) quarantines too, and a transient SQLSTATE retries, as the
incumbent's does. The plan is `plan` in `src/lib.rs`; the statements run in
`src/postgres.rs`, each checked for its placeholder count and for types sent
as text.

The reset is the group's `truncate-owned-tables` over its two tables, through
the shared runner's `truncate_owned_tables`; a foreign key into either from
outside the group refuses it.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies the fact, or quarantines it when PostgreSQL
refuses a statement the native side never reaches (the stall is found before
the first statement runs):

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a bind that is an array or object (node-postgres sends a PostgreSQL array
  literal or `JSON.stringify` text in JavaScript's member order);
- a number beyond the double range (`1e400`) in a fact payload, which does
  not parse.

The case decider writes none of these. The census before wiring should look
for them.

## Evidence and cutover

`feedback-case-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column of both tables (times as stored
text), the ledger and quarantine through every fact type, the defaults,
truthiness and work item renderings, replays and stale versions, handback in
both directions, truncate and replay, operator rebuild, a foreign-key
dependent, the handler's throws and PostgreSQL rejections with their retries,
and the stalls. The native checkpoint is pinned through the receipts; the two
sides' checkpoints are not compared.

The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. Commands depend on this table, so a native stall or
handback lag delays them, not only reads:

- the case commands (`api/runtime.ts`) find a case's stream through
  `getFeedbackCaseStreamId` and `getFeedbackCaseStreamIdByInvitationId`
  (`read-model/queries.ts`), so a case the group has not opened yet cannot be
  triaged, assigned or redacted;
- the attention queue and staff digest (`attention/read-model/queries.ts`)
  and the attention route's delivery metrics join or count the cases.

While a reset truncates and replays, the case table is partial, so a command
on a case not yet replayed reports `case-not-found` and redaction protection
finds no case; the incumbent's reset has the same window.