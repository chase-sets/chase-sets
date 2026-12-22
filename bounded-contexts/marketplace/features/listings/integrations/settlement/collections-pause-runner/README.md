# Marketplace collections pause runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`marketplace-settlement-negative-balance-projection` group (Settlement into
Marketplace, revision 1, order 91) under the group lease
`projection-group:marketplace.marketplace-settlement-negative-balance-projection`
and the checkpoint
`marketplace-settlement-negative-balance-projection:settlement:v1`, on the
shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`. The worker's
host serves it as the group `balance-pause`.

It writes no table. When Settlement opens collections on a seller's negative
balance, the `marketplace.seller-listing-availability.disabled` fact that pauses
their listings is its whole output.

Each fact becomes the incumbent's `disableSellerListingAvailability`
(`negative-balance-projection.ts`):

- The attempt is named by the source event and the account. Its events are
  stored as `mla_<fingerprint>:<index>` with the attempt's metadata, byte for
  byte as the incumbent names them, so either side finds what the other did.
- The seller's whole availability stream is read. If it holds the attempt, the
  fact is done, whatever the seller has done since. An attempt recorded for
  another account or request, or without the fact that ends it, quarantines.
- Otherwise the listings side is folded as `evolveSellerListingAvailability`
  does. Listings already paused for operations with no planned return stay as
  they are. Any other state appends one pause for operations, which leaves the
  offers side alone (`preserveOtherSide`).
- The pause is appended at the version that was read, for the account, as
  Marketplace's system user in its system tenant and with no trace, on the
  group's own target transaction. The pause, the stream head, the ledger row and
  the checkpoint commit together or not at all.
- What the handler or command throws quarantines the wallet's stream on both
  sides: an account that is not text or that the recovery contract's identity
  refuses, or a seller's stream with a fact the aggregate does not know or a
  payload that is not an object.

The incumbent registers this as a projection whose handler appends, not as a
reaction. The group therefore signals (`Projection::SIGNALS`) and applies up to
100 facts to a transaction, and its ledger records no output position.

The plan is `command` and `decide` in `src/lib.rs`; the read and the append are
the shared runner's `postgres::append`.

## A replay can pause a seller again

A fact that found the listings already paused appended nothing, so it left no
attempt behind. If the seller has resumed since, replaying that fact pauses
them again. The incumbent does the same. A fact that did append is safe to
replay. Before a rebuild, compare the sellers paused before and after it.

## Differences from the incumbent

- A seller's stream that moves between the read and the append is transient:
  the page rolls back, nothing is quarantined, and the same pass applies the
  fact again over the moved stream. The incumbent quarantines the wallet's
  stream on that race.
- A database failure while the seller's stream is read is transient, so the fact
  is applied again. The incumbent reports any failed read of a recorded attempt
  as an incomplete history and quarantines the wallet's stream.
- The commit notification for the wake relay is sent only when the worker says
  its own Marketplace event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_BALANCE_PAUSE_WAKES`. It is not
  attested: it changes when a consumer hears of an event, never what is stored.

## Evidence and cutover

`collections-pause-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and listing services on separate
schemas of one disposable database. It compares every column of the target's
events except their times, the stream heads, the row count of every Marketplace
table, the ledger, the checkpoints and the quarantine through:

- listings that are open, resumed, paused for another reason or already paused
  for operations, with the offers side and away windows beside them
- a fact repeated for one seller, a traced fact and the commit notifications
- handback in both directions, each side finding the other's pause
- a lost recovery marker and an operator's rebuild after sellers resumed
- a stream that moves under the command, and a ledger write that fails after
  the append and rolls it back
- each of the rejections, a retry that is still blocked, and one that pauses a
  seller and settles the fact deferred behind it
- a payload that stalls both groups, and its repair
- each kind of recorded attempt that conflicts

A census into an empty target proves nothing here, because the availability
streams the command reads are missing there. Before cutover, confirm the group
has no blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs.
