# Auth identity user projection runner

The opt-in `native-postgres` feature runs one leased pass of
`auth-identity-user-projection` (source Identity, target Auth, subscription
`auth.identity-user-projection` version 1, revision 1, checkpoint
`auth-identity-user-projection:identity:v1`), its leased replay-only recovery
and the operator's blocked-stream retry. Its settings are checked against
Auth's worker-graph contract and `context.json` (whose manifest subscription
the worker builds). This crate has no worker selection, grant, readiness,
wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Identity user fact becomes the statements of the
incumbent `buildAuthIdentityUserProjectionHandlers`. The statement texts are
the ones its helpers (`upsertRow`, `updateRow`, `transitionStatus`,
`appendJsonbArrayElement`, `patchJsonbArrayElement` and
`replaceJsonbArrayElement`) render, so the array work (appending, the unique
text-ordered auth method and passkey lists, patching a verified method and
replacing a social login by provider and subject) happens in PostgreSQL on
both sides:

- `identity.user.created` upserts the user as active with its payload
  `primaryContactMethod`, or else a primary email method when the email is
  truthy, then syncs the lookups.
- `identity.user.contact-method-added` and `contact-method-verified` update
  the stored methods, then sync the lookups to the methods the update
  returns (none when no user matched).
- The auth method, passkey, password, profile and status handlers update an
  existing user only.
- `identity.user.social-login-linked` replaces the link in the user's list,
  then upserts `auth_identity_user_social_login_links`, a view that keeps a
  row naming another user. When it keeps one, the runner reads its owner and
  writes the incumbent's `social_login_link_conflict` signal (provider, link
  key and at most ten user ids, never the subject) to standard error.

Syncing the lookups upserts one row for each normalized email (`trim` and `toLowerCase`), keeping the last method for
a value in that method's position, then does the same for phones with
`normalizeAuthPhoneNumber`. A row belongs to one user: it moves to another only
when that user has verified the value and the holder has not. Every bind is what node-postgres sends: SQL NULL
for null or undefined, a string as itself, a number or boolean as its
`JSON.stringify` text, and `JSON.stringify` text for each `jsonb` cast. A
stream id outside `identity.user-`, a looked-up method that is null, a
looked-up value or a social login email that is not a string throws in the
incumbent and quarantines the stream, as do PostgreSQL's rejections. The plan
is `plan` in `src/lib.rs`; the writes run in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows and converges on the same rows.

Auth also writes these tables outside the projection: registration
(`upsertRegisteredAuthIdentityUserMirror`) and magic-link sign-up
(`insertRegisteredAuthIdentityUserMirror`) write the user and its lookups
before the user is projected. Those writers are not part of this port and
keep running in the TypeScript API. The created fact's upsert then overwrites
their row, on either runner.

## Differences from the incumbent

- The incumbent upserts all of a user's email rows in one statement, and all
  its phone rows in another. This port sends the same rows as one statement
  each, in the same order, because the shared handler prepares only fixed
  text. The rows have distinct keys, so the rows written, and any rejection,
  are the same.
- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one.
- A created `userId`, or a social login `providerName` or `providerSubject`,
  that is not a string stalls the group. The incumbent coerces or trims them.
  No producer writes one.
- Each throw is found before a refused bind of the same fact, as the
  incumbent's transaction rolls back its earlier writes when it throws.

## Evidence and cutover

`auth-identity-user-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored Identity facts. It compares the three owned tables, the social
login view, the checkpoint, the ledger and quarantine through creation with
and without a primary method, duplicate and mixed-case lookups, a value two
users add and verify in every order, verification,
auth methods and passkeys (including repeats and a missing member), password,
profile and status updates, a social login relink and a conflicting second
user, updates of an unknown user, the type filter, handback in both
directions, replay in place, operator rebuild, throws and rejections with
their retries, and a replay that stops on blocked streams. The group is
required during bootstrap, so its cutover needs the runbook's readiness
fingerprint, bootstrap ordering and handback rehearsal like any other group.