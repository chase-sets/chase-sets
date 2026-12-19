# Commercial Terms account projection runner

The opt-in `native-postgres` feature runs one leased pass of
`commercial-terms-account-projection` (source Identity, target Commercial
Terms, subscription `commercial-terms.account-projection` version 1,
revision 1, checkpoint `commercial-terms-account-projection:identity:v1`),
its leased replay-only recovery and the operator's blocked-stream retry. Its
settings are checked against Commercial Terms' worker-graph contract and
`context.json` (whose manifest subscription the worker builds), and its
statements against the incumbent's text. This crate has no worker selection,
grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Identity account fact becomes the one statement of the
incumbent `buildCommercialTermsAccountProjectionHandlers`:

- `identity.account.created` upserts the account as active with its name,
  display name and account type, taking the account id from the payload.
- `identity.account.profile-updated` sets the name and display name, and
  `identity.account.founders-window-opened` the founders window's start and
  end, of an existing row only.
- Suspended, reactivated and closed set the status of an existing row.

Updates take the account id as `event.streamId.replace("identity.account-", "")`
does: the first occurrence is removed wherever it is, and a stream without it
names an account that does not exist, so its update touches nothing. No
handler throws before its statement.

Every bind is what node-postgres sends: SQL NULL for null or undefined, a
string as itself, and a number or boolean as its `JSON.stringify` text.
PostgreSQL's rejections (a missing id, name, display name or account type, or
a founders time it cannot parse) quarantine the stream on both sides. The plan
is `plan` in `src/lib.rs`; the write runs in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows, so an update that arrived before its
account's creation, and touched nothing then, lands on the row that now
exists, exactly as it does in the incumbent's own replay.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one.

## Evidence and cutover

`commercial-terms-account-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Identity facts. It compares the table, the checkpoint,
the ledger and quarantine through account creation, profile and founders
updates (including ones before creation), status changes, streams outside the
prefix, offset and microsecond founders times, number and boolean members,
the type filter, handback in both directions, replay in place (including
an early founders window it now applies), operator rebuild, rejections with their retries, and a replay that stops on blocked
streams. The group is required during bootstrap, so its cutover needs the
runbook's readiness fingerprint, bootstrap ordering and handback rehearsal
like any other group.
