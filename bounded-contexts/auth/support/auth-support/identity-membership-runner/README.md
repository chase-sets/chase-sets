# Auth identity membership projection runner

The opt-in `native-postgres` feature runs one leased pass of
`auth-identity-membership-projection` (source Identity, target Auth,
subscription `auth.identity-membership-projection` version 1, revision 1,
checkpoint `auth-identity-membership-projection:identity:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Auth's worker-graph contract and `context.json` (whose
manifest subscription the worker builds), and its statements against the
incumbent's helper calls and the helpers' rendering. This crate has no worker
selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Identity membership fact becomes the statements of the
incumbent `buildAuthIdentityMembershipProjectionHandlers`, as `upsertRow`,
`updateRow` and `transitionStatus` render them:

- `identity.membership.granted` upserts the membership as active with its
  user, account, role key and that role's grants, then upserts the same row
  into the per-user mirror. It takes the membership id from the payload.
- `identity.membership.role-changed` reads the stream's membership, sets the
  role key and grants of an existing row and, if the read found one, upserts
  the mirror with the stored user, account and status and the new role.
- Revoked and reinstated read the stream's membership, set its status of an
  existing row and, if the read found one, upsert the mirror with the stored
  user, account and role key, that role's grants and the new status.

The grants are `JSON.stringify(ROLE_PERMISSIONS[roleKey])`, bound to a
`jsonb` cast. A role key with no own entry (including an inherited method
name) binds SQL NULL, which both columns refuse. Every other bind is what
node-postgres sends: SQL NULL for null or undefined, a string as itself, and
a number or boolean as its `JSON.stringify` text. A stream id outside
`identity.membership-` throws in the incumbent and quarantines the stream, as
do PostgreSQL's rejections (a missing id, user, account or role, or an
unknown role). The plan is `plan` in `src/lib.rs`; the writes run in
`src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows and converges on the same rows.

Auth also writes the mirror outside the projection: registration
(`upsertActiveAuthIdentityMembershipMirror`) and magic-link sign-up
(`insertActiveAuthIdentityMembershipMirror`) write the owner's active mirror
row before the grant is projected. Those writers are not part of this port
and keep running in the TypeScript host.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one.
- A role key of `__proto__`, planned or stored, stalls the group. Its lookup
  reads `Object.prototype` and the incumbent stores `{}`. No producer writes
  one.

## Evidence and cutover

`auth-identity-membership-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Identity facts. It compares both tables, the checkpoint,
the ledger and quarantine through grants over an existing mirror row, role
changes, revocation and reinstatement (including ones before the grant),
number and boolean members, the type filter, handback in both directions,
replay in place, operator rebuild, throws and rejections with their retries,
and a replay that stops on blocked streams. The group is required during
bootstrap, so its cutover needs the runbook's readiness fingerprint,
bootstrap ordering and handback rehearsal like any other group.