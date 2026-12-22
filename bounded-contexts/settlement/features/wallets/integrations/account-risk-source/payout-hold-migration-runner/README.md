# Settlement payout hold migration runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`settlement-payout-review-hold-migration` group (Identity into Settlement,
revision 1, order 21) under the group lease
`projection-group:settlement.settlement-payout-review-hold-migration` and the
checkpoint `settlement-payout-review-hold-migration:identity:v1`, on the shared
runner's `run_fenced`, `recover_fenced` and `retry_fenced`. The worker's host
serves it as the group `payout-hold`.

It writes no table. The `settlement.payout-review-hold.{placed,released}` facts
it appends are its whole output.

Each change of an account's `manual-payout-review` badge brings the account's
payout review hold to that badge (`payout-review-hold-migration.ts`):

- The account's whole Identity stream is read again and folded for the badge, as
  the committed badge reader does, so what counts is how the badge stands now
  and not which way this fact moved it. The stream is the one the fact is on, so
  the group's own source role reads it.
- The hold's whole stream is read and decided as `decidePayoutReviewHold` does.
  A hold that already agrees with the badge, or that an operator or a risk alert
  ever decided, appends nothing. A replay is therefore harmless.
- Otherwise the hold is placed or released at the version that was read, for the
  account, as Settlement's system user with the badge fact's tenant and trace,
  on the group's own target transaction. The fact, the stream head, the ledger
  row and the checkpoint commit together or not at all.
- A badge that cannot be read is transient on both sides, so the group stalls on
  the fact and quarantines nothing: a failed read, a gap in the account's
  versions, an account that was never created or a fact its aggregate does not
  know.
- What the handler or the command throws quarantines the account's stream on
  both sides: a badge fact on a stream that is no account's, a blank account, a
  hold whose last fact is kept for another account, or a fact on the hold's own
  stream whose payload is not an object. One on the account's stream is a failed
  read instead.

The incumbent registers this as a projection whose handler appends, not as a
reaction. The group therefore signals (`Projection::SIGNALS`) and applies up to
100 facts to a transaction, and its ledger records no output position.

The plan is `account`, `badged` and `decide` in `src/lib.rs`; the reads and the
append are the shared runner's `source_stream` and `postgres::append`.

## Differences from the incumbent

- A hold's stream that moves between the read and the append is transient: the
  page rolls back, nothing is quarantined, and the same pass applies the fact
  again over the moved stream. The incumbent decides again up to three times on
  the spot and then quarantines the account.
- The incumbent folds the whole account, so it also stalls on an enforcement
  fact its aggregate refuses or a badge list it cannot sort. The badge depends on
  neither, so this port reads past them.
- The commit notification for the wake relay is sent only when the worker says
  its own Settlement event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_PAYOUT_HOLD_WAKES`. It is not
  attested: it changes when a consumer hears of an event, never what is stored.

## Evidence and cutover

`payout-hold-migration-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner, hold services and Identity's
committed badge reader on separate schemas of one disposable database. It
compares every column of the target's events except the ids and times each
appender makes for itself, the stream heads, the row count of every Settlement
table, the ledger, the checkpoints and the quarantine through:

- a badge given, taken away and given back, against no hold, a hold this
  migration placed, and one an operator or a risk alert decided
- a traced and an untraced fact, and the commit notifications each sends
- handback in both directions
- a lost recovery marker and an operator's rebuild, which append nothing again
- a stream that moves under the command, and a ledger write that fails after
  the append and rolls it back
- each badge that cannot be read, and its repair
- each of the rejections, a retry that is still blocked, and one that releases a
  hold and settles the fact deferred behind it

A census into an empty target proves nothing here, because the hold streams the
command reads are missing there. Before cutover, confirm the group has no
blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs.
