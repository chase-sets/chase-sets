# Settlement protection coverage projection runner

The opt-in `native-postgres` feature runs one leased pass of
`settlement-protection-coverage-projection` (source and target Settlement,
subscription `settlement.settlement-protection-coverage-projection` version
1, revision 1, checkpoint
`settlement-protection-coverage-projection:settlement:v1`, streams under
`settlement.`), its leased truncating reset-and-replay recovery and the
operator's blocked-stream retry. Its settings are checked against
Settlement's worker-graph contract, `context.json` and the coverage runtime's
handler set, and its statements against the incumbent's text. This crate has
no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the six coverage facts becomes the statements of the
incumbent `buildProtectionCoverageProjectionHandlers` with the values
node-postgres would bind, sent as text: a string as itself, a number or
boolean through `String`, undefined and null as NULL.

- A reservation upserts the coverage row, guarded by the stored stream
  version. A settlement, release or expiry updates it under the same guard;
  a release or expiry also requires the row to be still reserved.
- A rejection inserts its audit row once per coverage and idempotency key.
- A posted recovery inserts its row once per recovery id and then adds its
  amounts to the coverage totals under the version guard. A redelivered
  recovery on a later stream version adds them again, as the incumbent's
  does. Its evidence binds `JSON.stringify` of the member: NULL when it is
  undefined, otherwise its JSON text, whose member order the jsonb column
  does not keep.

The plan is `plan` in `src/lib.rs`. The incumbent throws one error of its
own: a settlement whose `allocation` is undefined or null fails reading
`platformFundedAmount` before any write, which quarantines the stream as
poison on both sides; any other non-object allocation binds NULL. PostgreSQL's
rejections (a NOT NULL, type or CHECK failure) quarantine the stream on both
sides.

The reset is the group's `truncate-owned-tables` over its three tables,
through the shared runner's `truncate_owned_tables`; a foreign key into them
from outside the group refuses it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an array as a PostgreSQL array literal and an object as
  `JSON.stringify` in its jsonb key order, which this port does not
  reproduce, so the group needs a handback to pass them. Every later truncate
  and replay over a history that holds such a fact stops there again and
  needs the same handback.
- A number beyond the double range (`1e400`) in a fact payload does not
  parse, so its page stalls the group the same way.

## Readers

All reservations of a currency fold into one pool stream, so a quarantined
coverage fact holds back every later coverage fact of that currency.
Money and workflow paths read these tables, not only operators:

- the wallet payment source projection reads a coverage row
  (`protectionCoverage.getCoverage`) to decide refund liability, and a
  missing row means no reservation;
- the inventory recovery workflow (`getProtectionCoverageByRemedy`) waits
  until the originating coverage is settled here;
- the runtime's reported availability (`getProtectionCoverageAvailability`)
  is computed from this projection, mirroring the pool aggregate, which
  decides new reservations;
- reconciliation and metrics, and the retention policy treats the tables as
  accounting evidence.

So a native stall, quarantine or handback lag delays refund liability and
recovery posting, not just reporting. A truncate and replay empties them
until it completes, as the incumbent's reset does; an operator rebuild on a
deployed environment has that cost.

## Evidence and cutover

`coverage-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate databases over the same stored facts. It compares
the three tables, the checkpoint, the ledger and quarantine through a full
lifecycle, terminations and the reserved-only guard, rejections and their
redelivery, recoveries and their redelivery, allocations that are not
objects, stale redeliveries, handback in both directions, truncate and
replay, operator rebuild, PostgreSQL rejections, the incumbent's own throw,
retries and the stalls. Before wiring, census the stored coverage facts for
the stalling shapes above.
