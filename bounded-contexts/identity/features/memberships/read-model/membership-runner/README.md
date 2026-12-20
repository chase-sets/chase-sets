# Identity membership projection runner

The opt-in `native-postgres` feature runs one leased pass of
`identity-membership-projection` (source and target Identity, subscription
`identity.identity-membership-projection` version 1, revision 1, checkpoint
`identity-membership-projection:identity:v1`, streams under `identity.`), its
leased truncating reset-and-replay recovery and the operator's blocked-stream
retry. Its settings are checked against Identity's worker-graph contract,
`context.json` and the membership module's handler set, its statements against
the incumbent's text, and its role grants against Auth's `ROLE_PERMISSIONS`.
This crate has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the statements of the incumbent
`buildMembershipProjectionHandlers`, in its order, with the values
node-postgres would bind, sent as text: a string as itself, a number or
boolean through `String`, undefined and null as NULL. Every write's last value
is the fact's recorded time.

- `identity.membership.granted` upserts the membership as active with the
  role's grants, then its per-user mirror row, taking every id from the
  payload.
- `identity.membership.role-changed` reads the membership's user, account and
  status, sets the role and its grants and, when the row was read, upserts the
  mirror with the new role and the stored status.
- `identity.membership.revoked` and `reinstated` read the user, account and
  role, set the status and, when the row was read, upsert the mirror with the
  stored role and the new status.

The grants are `JSON.stringify(ROLE_PERMISSIONS[roleKey])`: the role's list,
in Auth's order with each preset spread in place. A role key that is not one
of Auth's own roles (including an inherited name such as `toString`, and a
number, boolean, null or absent key) binds SQL NULL, which the NOT NULL
column rejects, as in the incumbent. Auth's `resolveRolePermissions` remains
the source of authority; this column is for display.

The last three handlers take the membership id from the stream through
`extractIdFromStreamId(streamId, "identity.membership-")`, which throws on
any other stream; that quarantines the stream on both sides, as do
PostgreSQL's rejections. The plan is `plan` in `src/lib.rs`; the reads and
mirror run in `src/postgres.rs`. The reset is the group's
`truncate-owned-tables` over both tables, through the shared runner.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself and applies the
  others, so the group needs a handback to pass them.
- A role key of `__proto__` stalls the group: the incumbent's lookup reads
  `Object.prototype` and stores `{}`. No producer writes one.
- A change to Auth's `ROLE_PERMISSIONS` fails this crate's tests until the
  copied table is updated, so both sides store the same grants.

## Evidence and cutover

`membership-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts, comparing both tables, the checkpoint, the ledger and
quarantine through grants for every role, role changes, revocation and
reinstatement (including of unknown memberships), unknown and scalar role
keys, a stream outside the membership prefix, handback in both directions,
truncate and replay, operator rebuild, rejections and retries, and the
stalls. Before wiring, census the stored membership facts for the stalling
shapes above. The group is required during bootstrap and its mirror serves
account selection, so its cutover needs the runbook's readiness fingerprint,
bootstrap ordering and handback rehearsal like any other group.