# Identity API key projection runner

The opt-in `native-postgres` feature runs one leased pass of
`identity-api-key-projection` (source and target Identity, subscription
`identity.identity-api-key-projection` version 1, revision 1, checkpoint
`identity-api-key-projection:identity:v1`, streams under `identity.`), its
leased truncating reset-and-replay recovery and the operator's blocked-stream
retry. Its settings are checked against Identity's worker-graph contract,
`context.json` and the API's handler set, and its statements against the
incumbent's text. This crate has no worker selection, grant, readiness, wake
or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the statements of the incumbent
`buildApiKeyProjectionHandlers`, in its order, with the values node-postgres
would bind, sent as text: a string as itself, a number or boolean through
`String`, undefined and null as NULL. Every write's last value is the fact's
recorded time, `event.timing.recordedAt`.

- `identity.api-key.created` upserts the key as active and its lookup row.
- `identity.api-key.rotated` reads the key's user, updates its prefix and,
  when a non-empty user was read, upserts an active lookup for the new prefix.
- `identity.api-key.revoked` reads the key's prefix and user, marks it
  revoked and, when the key was read, upserts a revoked lookup for the stored
  prefix and user.
- `identity.api-key.used` sets the last used time.

The last three take the key id from the stream through
`extractIdFromStreamId(streamId, "identity.api-key-")`, which throws on any
other stream; that quarantines the stream on both sides, as do PostgreSQL's
rejections (a NOT NULL or timestamp failure). The plan is `plan` in
`src/lib.rs`; the reads and lookups run in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over its two tables,
through the shared runner's `truncate_owned_tables`; a foreign key into
either from outside the group refuses it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.

## Evidence and cutover

`api-key-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. It compares both tables, the checkpoint, the ledger and
quarantine through creation, rotation, revocation and use, a rotation and a
revocation of an unknown key, numbers and booleans bound as text, a stream
outside the key prefix, handback in both directions, truncate and replay,
operator rebuild, PostgreSQL rejections and retries, and the stalls. Before
wiring, census the stored API key facts for the stalling shapes above: one
such fact stalls the group until a handback. The lookup table serves API key
authentication, so the cutover needs the runbook's readiness fingerprint and
handback rehearsal like any other group.
