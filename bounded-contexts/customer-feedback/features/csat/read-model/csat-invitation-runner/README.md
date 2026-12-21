# Customer Feedback CSAT invitation projection runner

The opt-in `native-postgres` feature runs one leased pass of
`customer-feedback-csat-invitation-projection` (source and target Customer
Feedback, subscription
`customer-feedback.customer-feedback-csat-invitation-projection` version 1,
revision 1, checkpoint
`customer-feedback-csat-invitation-projection:customer-feedback:v1`), its
leased truncating reset and replay and the operator's blocked-stream retry.
Its tests pin its settings to Customer Feedback's worker-graph contract and
`context.json`, its handler set and its no-`at` policy resolution to the
CSAT runtime's, its statements to the incumbent's text, its retention decode
to `privacy/domain/policy.ts` (with a fingerprint of both whole files), and
its policy read to `listActivePolicyDocuments`' filter and order and
`pickEffectiveCandidate`'s window. This crate has no worker selection,
grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the eleven invitation, survey and response facts
becomes the incumbent `buildCsatInvitationProjectionHandlers`' statements, in
the pass's transaction and in its order:

1. The invitation: `invitation.eligible` inserts the row from the fact's
   survey version and provenance (a later eligibility of the same invitation
   resets only its state, stream, `updated_at` and `last_stream_version`);
   every other type is the incumbent `update` over
   `customer_feedback_csat_invitations`, guarded by `last_stream_version`.
2. For `response.privacy-hold-placed`, `response.privacy-hold-released` and
   `response.redacted`, the `recordPrivacyAudit` row, kept on conflict and
   written only when the fact's time is no earlier than now less the
   retention policy's `structuralAuditDays`.

The binds are node-postgres's over the passthrough payload: strings as
themselves, numbers and booleans through `String`, `undefined` and `null` as
SQL NULL. The incumbent's own expressions are reproduced as JavaScript
evaluates them:

- `JSON.stringify` of the sampling decision and diagnostic binds NULL for
  `undefined` and JSON text otherwise, `null` included;
- the placed hold is `{ holdId, reason, actorId, placedAt, releasedAt: null }`
  without its undefined members; the columns are jsonb, so member order is
  not kept on either side;
- a redaction clears content unless its scope is exactly
  `"direct-identifiers"` and identifiers unless it is exactly
  `"response-content"`;
- the audit id is the template `${invitationId}:${action}:${occurredAt}`, so
  an undefined time renders `undefined` (and writes no row, since the
  cutoff comparison is NULL);
- `updated_at` is the fact's `event.timing.recordedAt` text; the stream
  version is the fact's.

The cutoff resolves `customer-feedback.retention-schedule` at the current
instant from the context's active `platform_policy_documents` rows, read in
the pass's transaction: the first document, by `effective_from`,
`updated_at` and `document_id` descending, whose window covers now, decoded
as `decodeRetentionPolicy` decodes it, or the default of 2555 days. A
document the incumbent refuses (any field not an integer from 1 through
10000) throws, as does a read through a missing or `null` nested object
(`surveyVersion`, `provenance` or `provenance.subject` on `eligible`,
`samplingDecision` on `suppressed`); both quarantine the stream on both
sides, with the invitation update rolled back. A permanent PostgreSQL
rejection (a smallint rating out of range, an unparsable time or integer)
quarantines too, and a transient SQLSTATE retries, as the incumbent's does.
The plan is `plan` in `src/lib.rs`, the policy in `src/policy.rs`, and the
statements run in `src/postgres.rs`, each checked for its placeholder count
and for types sent as text.

The reset is the group's `truncate-owned-tables` over its two tables, through
the shared runner's `truncate_owned_tables`; a foreign key into either from
outside the group refuses it.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies the fact or quarantines it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a bind that is an array or object (node-postgres sends a PostgreSQL array
  literal or `JSON.stringify` text in JavaScript's member order), including
  an array or object invitation id or time in the audit id's template;
- a retention field written as a string or an array, which `Number` coerces
  and this port does not;
- a policy window bound outside the years 100 through 9999, or `infinity`;
- a number beyond the double range (`1e400`) in a fact payload, which does
  not parse.

The invitation decider and the policy commands write none of these. The
census before wiring should look for them. The parity test exercises the
array and object binds and the string retention field; an `infinity` bound
and a policy number beyond the double range are not exercised.

Two timing differences do not change what is written for any stored fact
and document: the incumbent's resolver may serve a candidate set it read up
to its cache age earlier, where this port reads the documents in the pass's
transaction; and each side takes the current time when it applies the fact,
so a hold or redaction exactly at the cutoff can be decided differently on a
replay at a different time on either side.

## Evidence and cutover

`csat-invitation-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts and policy documents. It compares every column of both
tables, the ledger and quarantine through every fact type, the redaction
scopes and holds, the default and an active policy's audit cutoff, replays,
handback in both directions, truncate and replay,
operator rebuild, a foreign-key dependent, the handler's throws, a refused
policy and PostgreSQL rejections with their retries, and the stalls. The
native checkpoint is pinned through the receipts; the two sides'
checkpoints are not compared.

The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. Beyond the group's own tables, the native role needs
SELECT on `platform_policy_documents`. That table is the Customer Feedback
`platform-policy-document-projection`'s, so the cutoff follows the policy as
of that group's last pass, as the incumbent's resolver does. The retention
sweep `expired-response-privacy-audit`
(`support/runtime-support/retention-policy.ts`) also deletes from the audit
table under the default window; it is a second writer that this group's
replay does not coordinate with, as today. Commands and other readers depend on these tables, so
a native stall or handback lag delays them, not only reads:

- the invitation commands and their queries (`csat/read-model/queries.ts`)
  find an invitation, its public reference and the sampling cooldown here;
- the case context's submitted-response source
  (`cases/integrations/csat/submitted-response-source.ts`) reads submitted
  responses from it;
- the privacy runtime and the retention policy support read and redact
  through it.

While a reset truncates and replays, both tables are partial, so a command
on an invitation not yet replayed cannot find it, and the audit trail is
rebuilt from the facts under the policy current at replay time; the
incumbent's reset has the same window.
