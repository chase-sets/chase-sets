# Auth identity account projection runner

The opt-in `native-postgres` feature runs one leased pass of
`auth-identity-account-projection` (source Identity, target Auth,
subscription `auth.identity-account-projection` version 1, revision 1,
checkpoint `auth-identity-account-projection:identity:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Auth's worker-graph contract and `context.json` (whose
manifest subscription the worker builds), and its statements against the
incumbent's helper calls and the helpers' rendering. This crate has no worker
selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Identity account fact becomes the one statement of the
incumbent `buildAuthIdentityAccountProjectionHandlers`, as `upsertRow`,
`updateRow` and `transitionStatus` render it:

- `identity.account.created` upserts the account as active with its name,
  display name and account type, taking the account id from the payload.
- `identity.account.profile-updated` sets the name and display name of an
  existing row for the stream's account.
- Suspended, reactivated and closed set the status of an existing row, with
  the status bound as text.

Every bind is what node-postgres sends: SQL NULL for null or undefined, a
string as itself, and a number or boolean as its `JSON.stringify` text. A
stream id outside `identity.account-` throws in the incumbent and
quarantines the stream, as do PostgreSQL's rejections (a missing id, name,
display name or account type). The plan is `plan` in `src/lib.rs`; the
write runs in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows and converges on the same rows.

Auth also writes this table outside the projection: after a personal identity
is created, `insertCreatedAuthIdentityAccountMirror` inserts a placeholder
row that the projection's later creation overwrites. That writer is not part
of this port and keeps running in the TypeScript host.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one.

## Evidence and cutover

`auth-identity-account-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Identity facts. It compares the table, the checkpoint,
the ledger and quarantine through account creation over an existing mirror
row, profile updates (including one before creation), status changes, number
and boolean members, the type filter, handback in both directions, replay in
place, operator rebuild, throws and rejections with their retries, and a
replay that stops on blocked streams. The group is required during bootstrap,
so its cutover needs the runbook's readiness fingerprint, bootstrap ordering
and handback rehearsal like any other group.
