# Marketplace listing moderation reaction runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`marketplace-listing-moderation-reaction`, the host's `moderate-listing`, on
the shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`. It is
revision 1, under the lease
`projection-group:marketplace.marketplace-listing-moderation-reaction` and the
checkpoint `marketplace-listing-moderation-reaction:platform-operations:v1`.

It writes no table of its own. An operator's Listing Removal Directive appends
one `marketplace.listing.operator-unlisted` event to that listing's stream,
`marketplace.listing-<listing>`, from which the listing leaves sale everywhere.

- The directive is read by Platform Operations' closed reader,
  `chase-sets-reported-content-facts`.
- The listing's whole stream is read, folded and decided as
  `evolveMarketplaceListing` and `decideListingRemoval` do. A listing that is
  not on sale is left alone. So is one that already followed this action, even
  if its seller published it again since, so a replay appends nothing.
- The event names the operator's action, the listing's owner, the directive's
  own time and a new `lea_` id. It is appended at the version that was read,
  with the fact's tenant, audit and trace, on the group's own target
  transaction. The event, the stream head, the ledger row that records the
  event's position and the checkpoint commit together or not at all.
- What the reader, the fold or the decision throws quarantines the reported
  content's stream on both sides: a record outside the closed contract, a
  listing that does not exist or has no owner, or a stored listing event the
  aggregate refuses.

The plan is `command` and `decide` in `src/lib.rs`; the read and the append are
the shared runner's `postgres::append`.

## A listing a repricing request holds

An exact repricing request reserves the listing it decided on. Before
Marketplace's event store takes a listing off sale it closes the listing to new
requests, gives each open one a final outcome, which aborts it if it had none,
and releases what it held. The shared runner's `postgres::predicate` does the
same: the fact rolls back, the requests are settled in transactions of their
own, and the fact is applied again.

A request with no readable terminal keeps the listing reserved. The group then
retries the directive, and quarantines it once its first attempt is a minute
old. The incumbent quarantines it on its second attempt. An operator's retry
applies it on either side once the request has ended.

## Differences from the incumbent

- A stream that moves between the read and the append is transient: the page
  rolls back, nothing is quarantined, and the same pass applies the directive
  again. The incumbent tries the command twice, then quarantines it.
- A time before the year 1000 stalls the group. No producer writes one.
- A channel-only creation must have exactly its contract's members and its four
  version values. The checks inside the other members are not repeated, since
  the command that writes one makes them.
- The incumbent folds from a stored aggregate snapshot where it has one, and
  stores a new one when the last is a hundred events old. This port always reads
  the whole stream and stores none. A snapshot is a cache, and the incumbent's
  next command stores the one that this port's events made due.
- The commit notification for the wake relay is sent only when the worker says
  its own Marketplace event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_MODERATE_LISTING_WAKES`. It is not
  attested: it changes when a consumer hears of an event, never what is stored.

## Evidence and cutover

`listing-moderation-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and listing services on separate
schemas of one disposable database. It compares every column of the target's
events except the ids and times each appender makes for itself, the stream
heads, the reservations with their requests and closed generations, the row
count of every Marketplace table, the ledger with its output positions, the
checkpoint and the quarantine through:

- a listing on sale, on a channel only, never published, withdrawn, with a long
  history, and stored without its id; a repeated and a second action; a
  directive without an operator and a traced one; and another type
- the commit notifications, and handback in both directions, with a listing its
  seller published again
- listings held by an open, a committed and an aborted request, by two at once,
  and by a request whose terminal arrives late
- a lost recovery marker and an operator's rebuild, which append nothing again
- a time this port does not evaluate, which stalls until it is corrected
- each of the refusals above, a retry that is still blocked, and retries that
  append once the listing arrives or the record is corrected

A stream that moves under the command, and a ledger write that fails after the
append, are the shared runner's own paths. Ordering's
`support-cancellation-native-runner-parity.db.test.ts` proves both.

A census into an empty target has none of Marketplace's listings, so it reports
every directive as blocked. It shows only that the reader takes each stored
record. Before cutover, confirm that the incumbent's group has no blocked
stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and `event_owner_stream_invalidations`,
SELECT and UPDATE on `event_owner_stream_reservations` and
`event_request_terminals`, SELECT on `event_configuration_store_identity` and
USAGE on the events' position sequence, beside the grants every group needs.
