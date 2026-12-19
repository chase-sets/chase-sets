# Fulfillment account projection runner

The opt-in `native-postgres` feature runs one leased pass of
`fulfillment-account-projection` (source Identity, target Fulfillment, subscription
`fulfillment.account-projection` version 1, revision 1, checkpoint
`fulfillment-account-projection:identity:v1`), its leased replay-only recovery and the
operator's blocked-stream retry. Its settings are checked against Fulfillment's
worker-graph contract and `context.json` (whose manifest subscription the
worker builds), and its statements against the incumbent's text. This crate
has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Identity account fact becomes the one statement of the
incumbent `buildFulfillmentAccountProjectionHandlers`:

- `identity.account.created` upserts the account as active with its display
  name, taking the account id from the payload.
- `identity.account.profile-updated` upserts the stream's account name, keeping a known status (or active for a new row).
- Suspended, reactivated and closed set the stream's account status, and
  touch an existing row only.

Every bind is what node-postgres sends: SQL NULL for null or undefined, a
string as itself, and a number or boolean as its `JSON.stringify` text. A
stream id outside `identity.account-` throws in the incumbent and
quarantines the stream, as do PostgreSQL's rejections (a created account
without an id or a display name). The plan is `plan` in `src/lib.rs`; the write runs
in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares: a replay
converges on the same rows.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one.

## Evidence and cutover

`fulfillment-account-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored Identity facts. It compares the table, the checkpoint, the ledger
and quarantine through account creation, profile updates (including one
before creation), status changes, number and boolean names, the type filter,
handback in both directions, replay in place, operator rebuild, throws and
rejections with their retries, and a replay that stops on blocked streams.
The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.
