# Customer Feedback CSAT analytics projection runner

The opt-in `native-postgres` feature runs one leased pass of
`customer-feedback-csat-analytics-projection` (source and target Customer
Feedback, subscription
`customer-feedback.customer-feedback-csat-analytics-projection` version 1,
revision 1, checkpoint
`customer-feedback-csat-analytics-projection:customer-feedback:v1`), its
leased truncating reset and replay and the operator's blocked-stream retry.
Its tests pin its settings to Customer Feedback's worker-graph contract and
`context.json`, its handler set to the CSAT runtime's registration and its
statement to the incumbent's template, with a fingerprint of the whole
incumbent handler file. This crate has no worker selection, grant,
readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the six facts (`customer-feedback.invitation.eligible`,
`issued`, `presented`, `dismissed`, `expired` and
`customer-feedback.survey.submitted`) becomes the incumbent
`buildCsatAnalyticsProjectionHandlers`' upsert of the fact's
`csatAnalyticsFactPatch` into `customer_feedback_csat_analytics_facts`, in the
pass's transaction. The upsert keeps each column's first non-null value and
the greatest position and recorded time, so replays, duplicates and
out-of-order facts converge, as in the incumbent.

The binds are node-postgres's over the passthrough payload: strings as
themselves, numbers and booleans through `String`, `undefined` and `null` as
SQL NULL. The incumbent's own expressions are reproduced as JavaScript
evaluates them:

- `surveyVersion?.surveyKind ?? null` and its siblings bind null for a
  missing, null or primitive survey version;
- `provenance.outcomeCode`, `provenance.samplingCohortKey` and
  `samplingDecision.cohortKey` read a primitive's members as `undefined`;
- the last position is the fact's global position and the last recorded time
  its `event.timing.recordedAt` text.

A missing or `null` `provenance` (on `eligible` and `issued`) or
`samplingDecision` (on `issued`) throws in the incumbent and quarantines the
stream on both sides; the throw comes before any bind is sent. A permanent
PostgreSQL rejection (the rating check, an unparsable time or number)
quarantines too, and a transient SQLSTATE retries, as the incumbent's does.
`created_at` and `updated_at` are the database's `now()` on both sides, so
they differ between any two runs and are not compared. The plan is `plan` in
`src/lib.rs`; the statement runs in `src/postgres.rs`, checked for its
placeholder count and for types sent as text.

The reset is the group's `truncate-owned-tables` over its table, through the
shared runner's `truncate_owned_tables`; a foreign key into it from outside
the group refuses it.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies the fact, or quarantines it when PostgreSQL
refuses its statement:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a bind that is an array or object (node-postgres sends a PostgreSQL array
  literal or `JSON.stringify` text in JavaScript's member order);
- a number beyond the double range (`1e400`) in a fact payload, which does
  not parse.

The invitation decider writes none of these. The census before wiring should
look for them.

## Evidence and cutover

`csat-analytics-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column but the two `now()` times, the
ledger and quarantine through every fact type, first-value merges over
replays and a submission stored before its eligibility, handback in both directions,
truncate and replay, operator rebuild, a foreign-key dependent, the handler's
throws and PostgreSQL rejections with their retries, and the stalls. The
native checkpoint is pinned through the receipts; the two sides' checkpoints
are not compared.

The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. The CSAT analytics query (`read-model/analytics-query.ts`)
reads this table, and the admin invitation queue (`listCsatAdminQueue` in
`read-model/queries.ts`) joins it for each rating, so a native stall or
handback lag delays both. While a reset truncates and replays, the table is partial; the
incumbent's reset has the same window.