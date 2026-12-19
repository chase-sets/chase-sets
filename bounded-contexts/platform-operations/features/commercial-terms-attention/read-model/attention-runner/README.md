# Commercial Terms effective-date attention projection runner

The opt-in `native-postgres` feature runs one leased pass of
`commercial-terms-effective-date-attention-projection` (source Commercial
Terms, target Platform Operations, subscription
`platform-operations.commercial-terms-effective-date-attention-projection`
version 1, revision 1, checkpoint
`commercial-terms-effective-date-attention-projection:commercial-terms:v1`), its
leased replay-only recovery and the operator's blocked-stream retry. Its
settings are checked against Platform Operations' worker-graph contract and
`context.json`, and its handlers against the incumbent's text. This crate has
no worker selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each `platform-policy.document.created` or
`platform-policy.document.revised` fact becomes the statement of the incumbent
`buildCommercialTermsEffectiveDateAttentionProjectionHandlers`:

- A policy key starting `commercial-terms.schedule.` or
  `commercial-terms.agreement.` upserts the document's attention page with its
  kind, label, account, status and effective window, stamped with the stored
  fact's time. Any other policy key writes nothing.
- The label is the value's trimmed string label (`String.prototype.trim`),
  otherwise the document id as bound. The account is an agreement value's
  string `accountId`, otherwise NULL. A value that is not an object reads as
  an empty record.

A policy key that is not a string throws, as calling its missing `startsWith`
does. The throw quarantines the stream on both sides and writes nothing, as do
PostgreSQL's rejections (a missing id, status or start, a start that is not a
time). The plan is `plan` in `src/lib.rs`; the statement runs in
`src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows and converges on the same rows.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. Commercial Terms
  writes none.

## Evidence and cutover

`commercial-terms-attention-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored policy document facts. It compares the table (times as
the server renders them), the checkpoint, the ledger and quarantine through:

- schedules and agreements, trimmed and fallback labels, kept and dropped
  accounts, a value that is an array or missing, an offset start
- revisions, another policy key and the type filter
- a creation on a foreign stream
- handback in both directions, replay in place and operator rebuild
- throws (a missing and a number policy key) and rejections (a missing or
  invalid start, a missing status, a missing id) with their retries
- a replay that stops on blocked streams

The group is required during bootstrap, and Commercial Terms is an optional
source mounted only when present, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.
