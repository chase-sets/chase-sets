# Auth identity invitation projection runner

The opt-in `native-postgres` feature runs one leased pass of
`auth-identity-invitation-projection` (source Identity, target Auth,
subscription `auth.identity-invitation-projection` version 1, revision 1,
checkpoint `auth-identity-invitation-projection:identity:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Auth's worker-graph contract and `context.json` (whose
manifest subscription the worker builds), and its statements against the
incumbent's helper calls and the helpers' rendering. This crate has no worker
selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Identity invitation fact becomes the one statement of the
incumbent `buildAuthIdentityInvitationProjectionHandlers`, as `upsertRow`,
`updateRow` and `transitionStatus` render it:

- `identity.invitation.created` upserts the invitation as pending with its
  account, normalized email, role and expiry, taking the invitation id from
  the payload, no acceptor, and the stored event's audit actor as the inviter.
  Without `updateColumns`, a conflict overwrites every column but the id.
- `identity.invitation.resent` sets the expiry of an existing row for the
  stream's invitation.
- `identity.invitation.accepted` sets an existing row accepted with the
  payload's user.
- Cancelled, declined and expired set the status of an existing row, with
  the status bound as text.

Every bind is what node-postgres sends: SQL NULL for null or undefined, a
string as itself, and a number or boolean as its `JSON.stringify` text. The
inviter is read from the source session only for a creation; the event
store's audit columns are NOT NULL, so the incumbent's `?? null` never
applies. A stream id outside `identity.invitation-`, or an email that is not
a string (`normalizeAuthEmail` calls `trim` on it before any bind), throws in
the incumbent and quarantines the stream, as do PostgreSQL's rejections (a
missing id, account, email, role or expiry, or an expiry PostgreSQL cannot
parse). The plan is `plan` in `src/lib.rs`; the write runs in
`src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows and converges on the same rows. Auth
exempts the table from retention, and no other writer touches it.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one.
- `normalizeAuthEmail` is `trim()` with JavaScript's whitespace set, then
  `toLowerCase()` under V8's Unicode case tables. This port trims the same
  set and lowercases ASCII exactly. An email with any other character that
  Rust's tables would change (an uppercase letter beyond ASCII, a dotted
  capital I or a final-sigma context) stalls the group rather than risk a different text.
  Identity already lowercases each email with the same `toLowerCase` before
  it records the fact, so stored emails carry none. A unit test requires
  Rust's tables to be at least Unicode 17, the version of the incumbent's
  Node; an image toolchain with older tables could otherwise keep a character
  V8 lowercases. Hosted CI runs that test with the runner's toolchain, so the
  native host makes the same check when it compiles, which covers the image's.

## Evidence and cutover

`auth-identity-invitation-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Identity facts. It compares the table (expiry and update
times as the server renders them), the checkpoint, the ledger and quarantine
through creations by different inviters with trimmed and lowercased emails
(including non-ASCII lowercase ones), a creation on a stream outside the
prefix, a resend before creation, acceptance, every status, a number member,
the type filter, handback in both directions, replay in place, operator
rebuild, throws (non-string emails, foreign streams) and rejections (missing
role or expiry, an unparseable time) with their retries, and a replay that
stops on blocked streams. The group is required during bootstrap, so its
cutover needs the runbook's readiness fingerprint, bootstrap ordering and
handback rehearsal like any other group.
