# Auth session projection runner

The opt-in `native-postgres` feature runs one leased pass of
`auth-session-projection` (source and target Auth, subscription
`auth.auth-session-projection` version 1, revision 1, checkpoint
`auth-session-projection:auth:v1`, stream prefix `auth.`), its leased
truncating reset-and-replay recovery and the operator's blocked-stream retry.
Its settings are checked against Auth's worker-graph contract and
`context.json`, and its statements against the incumbent's source and the
helpers' rendering. This crate has no worker selection, grant, readiness,
wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each session fact becomes the statements of the incumbent
`buildSessionProjectionHandlers`, as `upsertRow`, `updateRow` and
`transitionStatus` render them:

- `auth.session.started` upserts the session as active with its user,
  account, available accounts, authentication method, expiry, session
  generation, and its recorded time as both start and update. It takes the
  session id from the payload.
- `auth.session.account-switched` sets the account of an existing row in
  `identity_sessions`, then in `identity_session_lookup`, for the stream's
  session.
- Revoked and expired set the status of an existing row in both tables, with
  the status bound as text.

The available accounts bind `JSON.stringify(availableAccountIds)` to a
`jsonb` cast: SQL NULL when absent (which the column refuses), otherwise the
member's JSON text, a JSON `null` included. The session generation is
`sessionGenerationOf(event.data) ?? 0`: a safe non-negative integer, or 0.
Every other bind is what node-postgres sends: SQL NULL for null or
undefined, a string as itself, and a number or boolean as its
`JSON.stringify` text. A stream id outside `auth.session-` throws in the
incumbent and quarantines the stream, as do PostgreSQL's rejections (a
missing id, user, account, method, expiry or available accounts, an
unparsable expiry, or a generation beyond `integer`). The plan is `plan` in
`src/lib.rs`; the writes run in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over both tables, through the
shared runner's `truncate_owned_tables`; a foreign key into either from
outside the group refuses it. Auth's retention job also deletes expired rows
from both tables outside the projection; that writer is not part of this port.
Session authority never reads these tables: actor resolution folds the
session stream.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound directly as an array or object stalls the group rather than
  send a different text: node-postgres sends a PostgreSQL array literal, or
  the object's `JSON.stringify` text in its jsonb key order. No producer
  writes one.

## Evidence and cutover

`session-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored session facts. It compares both tables, the checkpoint, the ledger and
quarantine through starts, account switches, revocation and expiry
(including ones before the start), generations, scalar members, the type
filter, handback in both directions, truncate and replay, operator rebuild,
throws and rejections with their retries, and a replay that stops on blocked
streams. Cutover needs the runbook's readiness fingerprint and handback
rehearsal like any other group.