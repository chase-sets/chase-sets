# Settlement support hold facts runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`settlement-support-hold-lifecycle-projection` group (Platform Operations into
Settlement, revision 1, order 81) under the group lease
`projection-group:settlement.settlement-support-hold-lifecycle-projection` and
the checkpoint
`settlement-support-hold-lifecycle-projection:platform-operations:v1`, on the
shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`.

It writes no table. The `settlement.support-hold.{placed,released,consumed}.v1`
facts it appends, which notifications route on, are its whole output.

Each step of a support case becomes the incumbent's command on the case's hold
(`support-hold-lifecycle-reaction.ts`):

- The hold's whole stream is read, folded and decided as
  `evolveSupportHoldLifecycle` and `decideSupportHoldLifecycle` do. An opened
  case places the hold once. A refund consumes it; any other resolution, a close
  or a cancellation releases it. A hold that has ended, or was never placed,
  appends nothing, so a replayed case is harmless.
- The fact is appended at the version that was read, with the case event's
  tenant, audit and trace, on the group's own target transaction. The fact, the
  stream head, the ledger row and the checkpoint commit together or not at all.
- What the handler or command throws quarantines the case's stream on both
  sides: an id, order, account or flow that is blank or not text; a resolved
  case with no resolution, or whose resolution type is not text while the hold
  is active; a time that is blank, absent or not text, a number or a list; or a
  stored hold fact the aggregate does not know or whose payload is not an
  object.

The incumbent registers this as a projection whose handler appends, not as a
reaction. The group therefore signals (`Projection::SIGNALS`) and applies up to
100 facts to a transaction, and its ledger records no output position.

The plan is `command` and `decide` in `src/lib.rs`; the read and the append are
the shared runner's `postgres::append`.

## Differences from the incumbent

- A hold's stream that moves between the read and the append is transient: the
  page rolls back, nothing is quarantined, and the same pass applies the case
  event again over the moved stream. The incumbent decides again up to three
  times on the spot and then quarantines the case.
- A time that is a number or a list, or text the shared runner's reading of
  `Date.parse` does not recognise, stalls the group rather than decide it
  differently. That includes text `Date.parse` itself refuses, which the
  incumbent quarantines. No source writes one.
- The commit notification for the wake relay is sent only when the worker says
  its own Settlement event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_HOLD_FACTS_WAKES`. It is not
  attested: it changes when a consumer hears of an event, never what is stored.

## Evidence and cutover

`support-hold-facts-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and command handler on separate
schemas of one disposable database. It compares every column of the target's
events except the ids and times each appender makes for itself, the stream
heads, the row count of every Settlement table, the ledger, the checkpoints and
the quarantine through:

- each way a hold ends, a case opened twice, a trailing close, and ends of a
  hold that was never placed
- a traced and an untraced case, and the commit notifications each sends
- handback in both directions
- a lost recovery marker and an operator's rebuild, which append nothing again
- a stream that moves under the command, and a ledger write that fails after
  the append and rolls it back
- each of the rejections, a retry that is still blocked, and one that places a
  hold and settles the close deferred behind it
- the two payloads that stall the group, and their repair

A census into an empty target proves nothing here, because the hold streams the
command reads are missing there. Before cutover, count the stored case events
whose time is not in the form `toISOString` writes, and confirm the group has no
blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs.
