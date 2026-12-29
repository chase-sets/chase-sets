# Identity user projection runner

The opt-in `native-postgres` feature runs one leased pass of
`identity-user-projection` (source and target Identity, subscription
`identity.identity-user-projection` version 1, revision 1, checkpoint
`identity-user-projection:identity:v1`, streams under `identity.`), its
leased truncating reset-and-replay recovery and the operator's blocked-stream
retry. Its settings are checked against Identity's worker-graph contract,
`context.json` and the users module's handler set, its statements against the
incumbent's text, and its normalizers and conflict signal against Identity's
own. This crate has no worker selection, grant, readiness, wake or serving
change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the statements of the incumbent
`buildUserProjectionHandlers`, in its order, with the values node-postgres
would bind, sent as text: a string as itself, a number or boolean through
`String`, undefined and null as NULL. Lists are written as `JSON.stringify`
text with JavaScript's numbers.

- `identity.user.created` upserts the user as active with the payload's id
  and names, and its contact methods: the primary contact method when it is
  truthy, otherwise a generated `<userId>-primary-email` method for a truthy
  primary email, otherwise none.
- `identity.user.profile-updated` sets the names.
- `contact-method-added` and `contact-method-verified` read the stored
  methods, append the new one (absent members left out, as `JSON.stringify`
  drops undefined) or set `verifiedAt` on the object method with that id (and
  remove it when the payload has none), and write them back.
- Created and both contact handlers then sync the lookups: they upsert one
  email row per object method whose `type` is
  `"email"`, keyed by `normalizeEmail(value)`, then the same for phones with
  `normalizePhoneNumber`, verified unless `verifiedAt` is null. A row belongs
  to one user: it moves to another only when that user has verified the value
  and the holder has not.
- `auth-method-enabled` and `passkey-registered` add a value to the stored
  list as a unique set; `auth-method-disabled` filters it. Each list is then
  sorted with `localeCompare`.
- `password-credential-attached` sets the credential id; `suspended` and
  `reactivated` set the status.
- `social-login-linked` replaces any stored link for the same provider
  subject with the whole payload, sorts the links by `localeCompare` of
  `providerName:providerSubject`, and upserts the view row, which keeps a row
  that names another user. When it keeps one, the runner reads its owner and
  writes the same subject-free signal as `reportSocialLoginLinkConflict`
  (provider, link key and at most ten sorted user ids) to standard error as
  `social_login_link_conflict {json}`.

Every handler but created takes the user id from the stream through
`extractIdFromStreamId(streamId, "identity.user-")`, which throws on any other
stream; that quarantines the stream on both sides, as do a lookup method or
link email whose value is not a string (the incumbent's `trim` throws) and
PostgreSQL's rejections (a NOT NULL or timestamp failure). The plan is `plan`
in `src/lib.rs`; the reads and writes run in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over its four tables,
through the shared runner's `truncate_owned_tables`; a foreign key into any
of them from outside the group refuses it.

## Collation

`localeCompare` resolves to the worker's default locale, which V8 sets to
en-US when the locale is unset or POSIX. The runner compares with ICU4X's
en-US collator at the version Discovery's item-detail runner pins, and sorts
stably, as V8 does. The parity test checks mixed case, digits and
punctuation against Node; the worker image's Node ICU must still be confirmed
to agree before wiring, as for the item-detail runner.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.
- A member the domain always records as a string stalls the group when it is
  not one: the created `userId`, the verified `contactMethodId`, the enabled
  `authMethod`, the passkey `credentialId`, and the link's `providerName` and
  `providerSubject`. The incumbent coerces such values into strings,
  compares them to prototype members or throws in its sort comparator.
- A stored list this projection never writes stalls the group: a column that
  is not an array, a null contact method, a list element that is not a
  string, or a link without string provider members.
- The conflict signal is a JSON line on standard error rather than
  `console.warn`'s formatting of the same fields.

## Evidence and cutover

`user-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on separate schemas of one disposable database over the same
stored facts. It compares all four tables, the checkpoint, the ledger and
quarantine through creation with a primary email, a primary contact method
and neither, profile updates, contact methods added and verified (with and
without `verifiedAt`), an email and a phone two users add and verify in every order, auth
methods and passkeys sorted with mixed case and punctuation, password
credentials, suspension and reactivation, social links replaced and sorted,
a conflicting link that keeps the first user's view row, an unknown user,
numbers and booleans bound as text, a stream outside the user prefix,
handback in both directions, truncate and replay, operator rebuild,
PostgreSQL rejections and retries, and the stalls. Before wiring, census the
stored user facts for the stalling shapes above: one such fact stalls the
group until a handback. The group is required during bootstrap and serves
sign-in lookups by email and phone, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.