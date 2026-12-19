# Account appeal projection runner

The opt-in `native-postgres` feature runs one leased pass of
`account-appeal-projection` (source and target Platform Operations,
subscription `platform-operations.account-appeal-projection` version 1,
revision 1, checkpoint `account-appeal-projection:platform-operations:v1`),
its leased replay-only recovery and the operator's blocked-stream retry. Its
settings are checked against Platform Operations' worker-graph contract and
`context.json`, and its handlers against the incumbent's text. This crate has
no worker selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each stored appeal fact becomes the reads and writes of the
incumbent `buildAccountAppealProjectionHandlers`, in its order:

- Every fact first takes the appeal key from its stream, which must start
  `platform-operations.account-appeal-` and name a nonempty key.
- `filed` needs a nonempty string `appealId` and stream version 1. It reads
  that appeal's seller version; with none it inserts the seller and operator
  rows at version 1 with status `filed`, and with one it does nothing.
- `review-started`, `outcome-recorded` and `withdrawn` resolve the appeal
  the stream key names, by appeal id or appealed action id, then read both
  versions. Both at or past the fact do nothing; both one behind and equal
  update both rows behind their version barrier; anything else throws.
  `outcome-recorded` sets status and outcome to `String(outcome)`, and the
  rationale, note and operator to `String()` of theirs, so a null note is
  the text `null` and a missing operator `undefined`. The other two clear
  them.

Each throw quarantines the stream on both sides and writes nothing: a stream
outside the prefix, a filing without a text id, off version 1 or without an
action, a version gap, or an update that loses its barrier. So do
PostgreSQL's rejections (a missing tenant, a version that is not an integer,
an outcome outside the CHECK). The plan is `plan`, `inserts` and `decide` in
`src/lib.rs`; the statements run in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows, where each fact is already applied
and does nothing.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A filing member bound as an array or object stalls the group rather than
  send a different text: node-postgres sends a PostgreSQL array literal, or
  the object's `JSON.stringify` text in its jsonb key order. The appeal
  aggregate writes none.
- The appeal lookup has no `ORDER BY`, so when a key matches more than one
  row (an appeal id equal to another appeal's action id) each side takes the
  first row its plan returns. Appeal ids are typed `apl` ids and appealed
  actions `enf` or `lea` ids, so such an overlap is not expected.

## Evidence and cutover

`account-appeal-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored appeal facts. It compares both histories, the checkpoint, the
ledger and quarantine through:

- filings with text, number and boolean members, transitions to each status,
  a stream keyed by the appealed action, a redelivered filing and the type
  filter
- handback in both directions, replay in place and operator rebuild
- throws (no action, an empty id, a second filing, a transition with no
  appeal, a foreign stream) and rejections (an outcome outside the CHECK, a
  missing tenant, a version that is not an integer) with their retries
- a replay that stops on blocked streams

The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.
