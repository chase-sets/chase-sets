# Identity invitation projection runner

The opt-in `native-postgres` feature runs one leased pass of
`identity-invitation-projection` (source and target Identity, subscription
`identity.identity-invitation-projection` version 1, revision 1, checkpoint
`identity-invitation-projection:identity:v1`, streams under `identity.`), its
leased truncating reset-and-replay recovery and the operator's blocked-stream
retry. Its settings are checked against Identity's worker-graph contract,
`context.json` and the API's handler set, and its statements against the
incumbent's text. This crate has no worker selection, grant, readiness, wake
or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the one statement of the incumbent
`buildInvitationProjectionHandlers` with the values node-postgres would bind,
sent as text: a string as itself, a number or boolean through `String`,
undefined and null as NULL. Every write's last value is the fact's recorded
time, `event.timing.recordedAt`.

- `identity.invitation.created` upserts the invitation as pending with its
  account, email, role and expiry, clearing any accepting user.
- `identity.invitation.resent` sets a new expiry.
- `identity.invitation.accepted` marks it accepted by the payload's user.
- `identity.invitation.cancelled`, `declined` and `expired` set that status.

All but creation take the invitation id from the stream through
`extractIdFromStreamId(streamId, "identity.invitation-")`, which throws on
any other stream; that quarantines the stream on both sides, as do
PostgreSQL's rejections (a NOT NULL or timestamp failure). The plan is `plan`
in `src/lib.rs`; the write runs in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over `identity_invitations`,
through the shared runner's `truncate_owned_tables`; a foreign key into it
from outside the group refuses it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.

## Evidence and cutover

`invitation-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. It compares the table, the checkpoint, the ledger and
quarantine through creation, resend, acceptance, cancellation, decline and
expiry, a resend of an unknown invitation, numbers and booleans bound as text,
a stream outside the invitation prefix, handback in both directions, truncate
and replay, operator rebuild, PostgreSQL rejections and retries, and the
stalls. Before wiring, census the stored invitation facts for the stalling
shapes above: one such fact stalls the group until a handback. Context
bootstrap requires this group, so the cutover needs the runbook's readiness
fingerprint and handback rehearsal like any other group.
