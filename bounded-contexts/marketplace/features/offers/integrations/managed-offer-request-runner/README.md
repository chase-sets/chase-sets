# Marketplace managed offer request runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`marketplace-managed-offer-reaction`, the host's `offer-work`, on the shared
runner's `run_fenced`, `recover_fenced` and `retry_fenced`. It is revision 1,
under the lease
`projection-group:marketplace.marketplace-managed-offer-reaction` and the
checkpoint `marketplace-managed-offer-reaction:pricing:v1`.

It writes no table. Each Market Price estimate requests one pass of work over
the managed offers on its exact Product, as the first event of a stream of its
own, `marketplace.offer-work-<work>`. Marketplace's scheduled runner claims that
work and carries it out, and stays with the incumbent. Work requested twice or
never is this port's only way to be wrong.

- The work is named by the SHA-256 of the Product and the estimate's id, as
  `JSON.stringify` writes them. An estimate that is applied again names the same
  work.
- A stream that already holds an event is work that was requested before,
  however far it has gone since, and appends nothing.
- The request is available from the time it is made, and carries the estimate's
  tenant and audit. It leaves the estimate's trace behind, as the incumbent
  does.
- An estimate whose Catalog Item or Product is not text quarantines its stream
  on both sides.

The plan is `request` in `src/lib.rs`; the append is the shared runner's
`postgres::append`.

## Differences from the incumbent

- The incumbent takes every conflict its event store reports to mean the work
  was requested before. That includes a deadlock or a serialization failure,
  which its store reports the same way. Here only a stream that holds an event
  means that: the others roll the page back and the estimate is applied again.
- The incumbent appends to its store directly, past the metadata its ledger
  reads, so its ledger row records that the estimate appended nothing. A caller
  that waits for what an estimate causes therefore stops waiting too early. Here
  the row records the position, as other reactions' do.
- The commit notification for the wake relay is sent only when the worker says
  its own Marketplace event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_OFFER_WORK_WAKES`. It is not
  attested: it changes when a consumer hears of an event, never what is stored.

## Evidence and cutover

`managed-offer-request-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and Marketplace services on
separate schemas of one disposable database. It compares every column of the
target's events except the ids and times each appender makes for itself, the
stream heads, the row count of every Marketplace table, the ledger, the
checkpoint and the quarantine through:

- a Product's estimate and its next one, a traced one, another tenant's, text
  that JSON escapes, empty ids and another type
- work the scheduled runner has finished, and a stream row with no event on it
- the commit notifications, and handback in both directions
- a lost recovery marker and an operator's rebuild, which request nothing again
- a payload that is no object, which stalls both until it is corrected
- estimates without an exact Product, a retry that is still blocked, and retries
  that request the work once the estimate is corrected
- a replay with a blocked stream

A stream that moves under the command, and a ledger write that fails after the
append, are the shared runner's own paths. Ordering's
`support-cancellation-native-runner-parity.db.test.ts` proves both.

A census into an empty target requests work for every stored estimate. Before
cutover, confirm that the incumbent's group has no blocked stream and that its
generation is `active`: a replay over a ledger that lost its streams would
request all of that work again.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs.