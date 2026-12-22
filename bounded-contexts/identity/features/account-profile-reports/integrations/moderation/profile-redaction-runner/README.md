# Identity profile redaction reaction runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`identity-profile-redaction-reaction`, the host's `moderate-profile`, on the
shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`. It is
revision 1, under the lease
`projection-group:identity.identity-profile-redaction-reaction` and the
checkpoint `identity-profile-redaction-reaction:platform-operations:v1`.

It writes no table. An operator's recorded redaction of a reported account's
display name appends two events to that account's stream,
`identity.account-<account>`: the redaction, and the profile update every
reader of the name already follows. A missed or doubled pair is its only way to
be wrong.

- The action is read by Platform Operations' closed reader,
  `chase-sets-reported-content-facts`. Every other target and action dispatches
  nothing, and neither does a record without an operator or one another user
  recorded.
- The account's eligibility lock, which every Identity command on the account
  takes, is held from before the read until the group's transaction ends.
- The account's whole stream is read, folded and decided as the incumbent's
  handler, `evolveAccount` and `decideProfileDisplayNameRedaction` do. An
  account that does not exist, is closed or belongs to another tenant decides
  nothing, and neither does an action whose redaction the stream already holds.
- A display name set at or after the time of the action stays: the owner wins a
  tie. The times are compared in whole milliseconds, as JavaScript reads them.
  An update that changes only the legal name is not a new display name.
- Both events are appended together at the version that was read, with the
  fact's tenant, audit and trace, on the group's own target transaction. The
  events, the stream head, the ledger row that records their positions and the
  checkpoint commit together or not at all.
- What the reader, the fold or the decision throws quarantines the reported
  content's stream on both sides: a record outside the closed contract, a stored
  account event or enforcement record the aggregate refuses, an account without
  a legal name, a history over 10,000 events, or one its stream head disagrees
  with.

The plan is `command` and `decide` in `src/lib.rs` over the shared
`chase-sets-identity-account-state` fold; the read and the append are the shared
runner's `postgres::append`.

## Differences from the incumbent

- The incumbent turns every failure into one closed error, so a lost
  connection, a lock or statement timeout, or a stream that moved quarantines
  the action until an operator retries it. Here those are transient: the page
  rolls back, nothing is quarantined and the action is applied again.
- The incumbent appends in a transaction of its own and commits it before its
  ledger row, which records that the action appended nothing. A caller that
  waits for what an action causes therefore stops waiting too early. Here the
  row records both positions, as every other reaction's does.
- An action recorded before the year 1000, and a stored badge that is not text,
  stall the group. No producer writes either.
- Identity's owner epochs are not enrolled. Identity classifies both events as
  leaving every authority it issues unchanged, so the incumbent enrols nothing
  for them either. A test pins that classification.
- The commit notification for the wake relay is sent only when the worker says
  its own Identity event store would send one. The host takes that decision
  beside the group's socket as `NATIVE_HOST_MODERATE_PROFILE_WAKES`. It is not
  attested: it changes when a consumer hears of an event, never what is stored.

## Evidence and cutover

`profile-redaction-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and Identity services on
separate schemas of one disposable database. It compares every column of the
target's events except the ids and times each appender makes for itself, the
stream heads, the row count of every Identity table, the ledger, the checkpoint
and the quarantine through:

- a redaction and the positions the native ledger records for it, its repeat, a
  later action after the owner took a new name, and a traced fact
- names set after the action, in its millisecond and a fraction of one before it
- accounts suspended, reactivated, badged, closed, missing, of another tenant,
  stored under another id and stored without a legal name
- other operators, targets, actions and another type
- the commit notifications, and handback in both directions
- a lost recovery marker and an operator's rebuild, which append nothing again
- what this port does not evaluate, which stalls until it is corrected
- histories of 10,000 events and of one more
- each of the refusals above, a retry that is still blocked, retries that append
  once the history or the record is corrected, and a replay with blocked streams

A stream that moves under the command, and a ledger write that fails after the
append, are the shared runner's own paths. Ordering's
`support-cancellation-native-runner-parity.db.test.ts` proves both.

A census into an empty target has none of Identity's accounts, so it redacts
nothing. It shows only that the reader takes each stored record. Before cutover,
confirm that the incumbent's group has no blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams` and USAGE on the events' position sequence,
beside the grants every group needs.
