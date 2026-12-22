# Identity founder claim reaction runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`identity-founder-claim-reaction`, the host's `founder-number`, on the shared
runner's `run_fenced`, `recover_fenced` and `retry_fenced`. It is revision 1,
under the lease `projection-group:identity.identity-founder-claim-reaction` and
the checkpoint `identity-founder-claim-reaction:marketplace:v1`.

It writes no table. The first listing or offer of an account whose founders
window has opened claims the next of 500 founder numbers and gives the account
its founding badge. A number given twice, skipped or lost is its only way to be
wrong.

- A listing claims for its seller and an offer for its buyer, never for the
  seller who receives it.
- The account's eligibility lock, which every Identity command on the account
  takes, is held from before the read until the group's transaction ends. The
  incumbent fences only a generated account id, and so does this port.
- The account's whole stream is read and folded by the shared
  `chase-sets-identity-account-state`. An account that does not exist, or whose
  window has not opened, claims nothing.
- The cohort is one stream, `identity.founders-cohort-global`. The next number
  is one more than its events. An account that holds a number keeps it, and once
  500 are claimed nobody else gets one.
- The claim and the badge are decided before either is appended, each at the
  version that was read, with the fact's tenant, audit and trace, on the group's
  own target transaction. Both events, the stream heads, the ledger row and the
  checkpoint commit together or not at all.
- What the fold or the decision throws quarantines the listing's or the offer's
  stream on both sides and keeps no number: an account event the aggregate
  refuses, a closed account, an act without an id, or a held number that is not
  a positive whole one.

The plan is `command`, `founder` and `decide` in `src/lib.rs`; the reads and the
appends are the shared runner's `postgres::append`.

## Differences from the incumbent

- The incumbent retries a claim up to 501 times when another writer moves the
  cohort's or the account's stream. Here the page rolls back and the act is
  applied again, which decides over the stream as it now is. A stream head its
  history never agrees with, which no writer leaves, therefore stalls the group
  until it is repaired; the incumbent gives up and quarantines the act.
- A list for an account id, and a stored badge that is not text, stall the
  group. No producer writes either.
- Identity's owner epochs are not enrolled. Identity classifies the badge as
  leaving every authority it issues unchanged, so the incumbent enrols nothing
  for it either. A test pins that classification.
- The commit notifications for the wake relay are sent only when the worker says
  its own Identity event store would send them. The host takes that decision
  beside the group's socket as `NATIVE_HOST_FOUNDER_NUMBER_WAKES`. It is not
  attested: it changes when a consumer hears of an event, never what is stored.

## Evidence and cutover

`founder-number-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's own subscription runner and Identity services on separate
schemas of one disposable database. It compares every column of the target's
events except the ids and times each appender makes for itself, the stream
heads, the row count of every Identity table, the ledger and the positions it
records, the checkpoint and the quarantine through:

- first listings and offers, their repeats, a traced act, and a time with a
  fraction of a millisecond
- accounts suspended, already badged, without a window, missing, of another
  tenant, stored under another id and without a generated id
- account ids that name no stream, and another type
- the commit notifications, and handback in both directions, each side numbering
  after the other
- a lost recovery marker and an operator's rebuild, which append nothing again
- what this port does not evaluate, which stalls until it is corrected
- each of the refusals above, a retry that is still blocked and retries that
  claim once the history or the act is corrected
- the 500th number, the founder after it, and a replay with blocked streams

A stream that moves under the command, and a ledger write that fails after the
append, are the shared runner's own paths. Ordering's
`support-cancellation-native-runner-parity.db.test.ts` proves both.

A census into an empty target has none of Identity's accounts, so it claims
nothing. It shows only that the reader takes each stored act. Before cutover,
confirm that the incumbent's group has no blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs.
