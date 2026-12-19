# Authenticity case projection runner

The opt-in `native-postgres` feature runs one leased pass of
`authenticity-case-projection` (source and target Authenticity, subscription
`authenticity.authenticity-case-projection` version 1, revision 1, checkpoint
`authenticity-case-projection:authenticity:v1`, streams under
`authenticity.`), its leased truncating reset-and-replay recovery and the
operator's blocked-stream retry. Its settings are checked against
Authenticity's worker-graph contract, `context.json` and the case runtime's
handler set, and its statements against the incumbent's text. This crate has
no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the one statement of the incumbent
`buildAuthenticityCaseProjectionHandlers` with the values node-postgres would
bind, sent as text: a string as itself, a number or boolean through `String`,
undefined and null as NULL, and the fact's stream version for the
`last_stream_version` guard.

- `authenticity.case.opened` upserts the case as awaiting inbound with its
  order, accounts, order snapshot, plan and opening time; its created and
  updated times are the fact's recorded time. An existing case changes only
  from a later stream version.
- `inbound-tracking-recorded`, `received`, `inspection-started`,
  `verdict-recorded`, `forwarded` and `returned` each update the case named by
  the payload's `caseId` (not the stream), setting the status where the
  incumbent does, their members and the updated time, only when the fact's
  stream version is later than the row's.

The order snapshot, plan, reason codes, checklist results, evidence photo
references and line notes are bound as `JSON.stringify` of the member into
jsonb placeholders: an absent member binds NULL, a null one JSON null, and
member order and number spelling do not reach the row. The handlers do not
throw; PostgreSQL's rejections (a NULL into a NOT NULL column, a second case
for one order, a time it cannot parse) quarantine the stream on both sides.
The plan is `plan` in `src/lib.rs`; the write runs in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over `authenticity_cases`,
through the shared runner's `truncate_owned_tables`; a foreign key into it
from outside the group refuses it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.

## Evidence and cutover

`authenticity-case-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares the table, the checkpoint, the ledger and
quarantine through a case taken through every transition, a returned case, a
transition for an unknown case, one whose stream version is behind the case it
names, a re-opening with a null snapshot and a numeric member, handback in
both directions, truncate and replay, operator rebuild, PostgreSQL rejections
and retries, and the stalls. Before wiring, census the stored case facts for
the stalling shapes above: one such fact stalls the group until a handback.
The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group.
