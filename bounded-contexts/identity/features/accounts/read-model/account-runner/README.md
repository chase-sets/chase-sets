# Identity account projection runner

The opt-in `native-postgres` feature runs one leased pass of
`identity-account-projection` (source and target Identity, subscription
`identity.identity-account-projection` version 1, revision 1, checkpoint
`identity-account-projection:identity:v1`, streams under `identity.`), its
leased truncating reset-and-replay recovery and the operator's blocked-stream
retry. Its settings are checked against Identity's worker-graph contract,
`context.json` and the account module's handler set, its statements against
the incumbent's text, and its badge and reason lists against Identity's own.
This crate has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the statements of the incumbent
`buildAccountProjectionHandlers`, in its order, with the values node-postgres
would bind, sent as text: a string as itself, a number or boolean through
`String`, undefined and null as NULL.

- `identity.account.created` upserts the account as active, taking the id,
  name, display name and type from the payload.
- `identity.account.profile-updated` sets the name and display name.
- Suspended, reactivated and closed set the status and, for a fact carrying an
  enforcement, its action id, reason, support-request reference and time,
  guarded by the stored global position. They parse the enforcement as
  `parseAccountEnforcementEventData` does, with suspension and closure taking
  the enforcement reasons and reactivation the reversal reasons; an empty
  payload only moves the status.
- `identity.account.founders-window-opened` sets the window's start and end.
- `identity.account.badge-assigned` and `badge-removed` read the stored
  badges, keep the known keys in their stored order, and write the set back:
  an assignment adds its key and sorts a unique set, a removal only filters.
  The founding-account badge also sets the founder number on assignment (when
  the payload has one, null included) and clears it on removal.

Every handler but created takes the account id from the stream through
`extractIdFromStreamId(streamId, "identity.account-")`, which throws on any
other stream; that quarantines the stream on both sides, as do an enforcement
the parser refuses and PostgreSQL's rejections (a NOT NULL, timestamp or
founder number failure). The plan is `plan` in `src/lib.rs`; the badge read
and write run in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over its two tables, through
the shared runner's `truncate_owned_tables`; a foreign key into either from
outside the group refuses it. The second table,
`identity_account_display_name_reservations`, is written by registration,
not by this projection, so a reset on either side empties it and no replay
restores it. This port keeps the incumbent's reset rather than change it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.
- An assigned badge key outside `accountBadgeKeys` stalls the group. The
  domain never records one; the incumbent writes an unknown string into the
  set (and drops it at the next change), and for some other values throws in
  its sort.

## Evidence and cutover

`account-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. It compares both tables, the checkpoint, the ledger and
quarantine through creation, profile updates, enforcement with and without a
reference, legacy status facts, the founders window, badge assignment and
removal over a stored set with unknown and repeated keys, an unknown account,
numbers and booleans bound as text, a stream outside the account prefix,
handback in both directions, truncate and replay (which empties the
reservations on both sides), operator rebuild, PostgreSQL rejections and
retries, a refused enforcement, and the stalls. Before wiring, census the
stored account facts for the stalling shapes above: one such fact stalls the
group until a handback. The group is required during bootstrap and serves
every account read, so its cutover needs the runbook's readiness fingerprint,
bootstrap ordering and handback rehearsal like any other group.