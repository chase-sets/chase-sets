# Marketplace buyer payment instrument runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of either of the two groups that end
a buyer's automatic offer payments when their payment method stops working, on
the shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`:

- the mirror, `marketplace.buyer-payment-instrument-projection`, from Payments
- the check, `marketplace.offer-payment-authorization-reconcile`, from
  Marketplace's own events

Both are revision 1 and replay-only. Each has its own group lease,
`projection-group:marketplace.<projection>`, and checkpoint,
`<projection>:<source>:v1`. They are separate groups that cut over separately.
They share a crate because the check reads what the mirror writes and is woken
by what it appends.

## The mirror

Payments publishes a buyer's whole list of payment methods. Each publication
becomes the incumbent's writes (`instrument-projection.ts`):

- It counts when its stream version is higher than the one the copy came from.
  An older one changes nothing.
- It replaces every payment method of that buyer. An empty list leaves none.
- `marketplace.buyer-payment-instrument.mirrored` is appended to the buyer's own
  stream on the group's target transaction, with the publication's tenant and
  actor, for the buyer. Its trace is left behind. The copy, the event, the stream
  head, the ledger row and the checkpoint commit together or not at all.

The incumbent registers this as a projection whose handler appends, not as a
reaction. The group therefore signals (`Projection::SIGNALS`) and applies up to
100 facts to a transaction, and its ledger records no output position.

## The check

A changed copy, an authorization and a resumed one each make the check look at
that buyer's authorization as it stands (`reconcile` in `api/runtime.ts`):

- The buyer's whole authorization stream is read and folded. An authorization
  that is not active, or that charges the balance alone, has no payment method to
  lose.
- The method still serves while the copy holds it in the category it was
  authorized in, ready, eligible for checkout and not removed.
- Otherwise `payment-method-unavailable` and the standing fact that follows it
  are appended at the version that was read, for the buyer, with the fact's
  tenant and actor and without its trace.

It writes no table and is a reaction: it applies one fact to a transaction, and
the ledger row records the positions of what it appended.

The plan is `src/mirror.rs` and `src/check.rs`. The check accepts the records
`offer-payment-authorization-runner` does, and the reads and appends are the
shared runner's `postgres::append`.

## What quarantines and what stalls

- A publication without an account, with a time or a list PostgreSQL or the
  handler refuses, or with a payment method that is listed twice or lacks a
  value, quarantines the buyer's publications.
- An authorization history the check does not trust quarantines the stream of the
  fact it was read for: a gap, a type or member that is not known, another
  account's fact, an operation recorded twice, or a change whose standing fact is
  missing or says otherwise.
- A payload that is not an object stalls the group before that fact.

## Differences from the incumbent

- A stream that moves between the check's read and its append rolls the page
  back, and the same pass applies the fact again over the moved stream. The
  incumbent reads the stream again inside its handler. Nothing is quarantined on
  either side.
- A database failure while the history is read is transient, so the fact is
  applied again.
- An array or object where the mirror binds a scalar stalls the group.
  node-postgres sends a text of its own making for it, which this port does not
  build. Payments publishes none.
- The commit notification for the wake relay is sent only when the worker says
  its own Marketplace event store would send one. It is not attested: it changes
  when a consumer hears of an event, never what is stored.

## Evidence and cutover

`payment-instrument-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runners and authorization services on
separate schemas of one disposable database. It compares both tables, every
column of the target's events except the ids and times each appender makes for
itself, the stream heads, the row count of every Marketplace table, the ledger
with its output positions, the checkpoints, the generations and the quarantine
through:

- publications that replace, empty and precede a buyer's copy, loose values, a
  traced fact and a type that is not read
- an authorization whose method is kept, removed, removed later, of another
  category, not ready or not eligible, one that is held and one that charges the
  balance, and authorizations resumed with a method that works and one that does
  not
- the commit notifications, and handback in both directions
- another worker's lease, two workers at once and a pass killed between its
  writes and its append
- an authorization revoked between the check's read and its append
- a ledger write that fails after the append and rolls it back
- lost recovery markers and an operator's rebuild, which append nothing again
- each of the rejections above, retries that are still blocked, and retries that
  apply a corrected publication with the one deferred behind it and an
  authorization whose standing fact has arrived

A census of the mirror into an empty target replays every publication. One of the
check also needs the authorization streams, which the census copies first, and
the mirror's copies, so name the mirror before it. Before cutover, confirm that
neither group has a blocked stream.

The target role needs these grants, beside those every group needs:

- SELECT, INSERT and UPDATE on `marketplace_buyer_payment_instrument_snapshots`
- SELECT, INSERT and DELETE on `marketplace_buyer_payment_instruments`
- SELECT and INSERT on `event_store_events`, SELECT, INSERT and UPDATE on
  `event_store_streams` and USAGE on the events' position sequence
