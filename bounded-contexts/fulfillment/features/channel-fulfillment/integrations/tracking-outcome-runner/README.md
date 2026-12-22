# Fulfillment tracking outcome runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`fulfillment-channel-tracking-writeback-subscription` group (Channels into
Fulfillment, revision 1) under the group lease
`projection-group:fulfillment.fulfillment-channel-tracking-writeback-subscription`
and the checkpoint
`fulfillment-channel-tracking-writeback-subscription:channels:v1`, on the shared
runner's `run_fenced`, `recover_fenced` and `retry_fenced`. The worker's host
serves it as the group `shipped-outcome`.

It writes no table. The `fulfillment.channel-package.write-back-recorded` facts
it appends are its whole output.

Channels reports how telling an order's channel that it shipped ended
(`tracking-writeback.ts`). Each report:

- reads the package's whole stream from Fulfillment's own event store
- appends nothing when the stream already records the report's operation, so a
  replay is harmless
- is matched to the package's latest dispatch: the order, its kind (`tracking`
  when the report names none), its attempt, its channel reference and the label.
  A seller's retry on the stream stands in for the attempt alone
- appends the outcome at the version after the one read, with the dispatch's
  tenant and account, the report's user and no trace. The fact, the stream head,
  the ledger row and the checkpoint commit together or not at all.

What does not fit is treated as the incumbent treats it:

- A report that matches no dispatch yet, or whose package cannot be read, is
  transient. The group stalls on it and quarantines nothing.
- Orders on a dispatch that are no list or hold a null before the reported order,
  and a gap in the package's versions, quarantine the report's stream.

The incumbent registers this as a projection whose handler appends, not as a
reaction. The group therefore signals (`Projection::SIGNALS`) and applies up to
100 facts to a transaction, and its ledger records no output position. The
incumbent's append also runs the channel record projector, which handles no fact
of this type.

The plan is `report`, `stream` and `decide` in `src/lib.rs`; the append is the
shared runner's `postgres::append`.

## Differences from the incumbent

- A report whose `packageId` is a list or an object stalls the group. The
  incumbent would name a stream after JavaScript's rendering of it.
- A package's stream that moves between the read and the append is transient on
  both sides. Here the same pass applies the report again over the moved stream.
- A package fact the driver cannot convert, such as a number beyond a double,
  quarantines the report here. The incumbent reads that number as `Infinity`. The
  event store's own append stores no such fact.
- The commit notification for the wake relay is sent only when the worker says
  its own Fulfillment event store would send one, which today it does not. The
  host takes that decision beside the group's socket as
  `NATIVE_HOST_SHIPPED_OUTCOME_WAKES`. It is not attested: it changes when a
  consumer hears of an event, never what is stored.

## Evidence and cutover

`tracking-outcome-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and channel package runtime on
separate schemas of one disposable database. It compares every column of the
target's events except the ids and times each appender makes for itself, the
stream heads, the row count of every Fulfillment table, the ledger, the
checkpoints and the quarantine through:

- each kind and state of report, a repeated operation, a later dispatch, a
  retried attempt, a blank tenant and account, and a fact the filter leaves out
- handback in both directions
- the commit notification, a lost recovery marker and an operator's rebuild,
  which append nothing again
- a stream that moves under the command, and a ledger write that fails after
  the append and rolls it back
- each report that has to wait, a package and a report that cannot be read, and
  their repair
- each of the rejections, a retry that is still blocked, and one that records an
  outcome and settles the report deferred behind it

A census into an empty target proves nothing here, because the package streams
the handler reads are missing there. Before cutover, confirm the group has no
blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs.
