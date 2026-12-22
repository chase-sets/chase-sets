# Commercial Terms founders window reaction runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`commercial-terms-founders-window-reaction`, the host's `founders-window`, on
the shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`. It is
revision 1, under the lease
`projection-group:commercial-terms.commercial-terms-founders-window-reaction`
and the checkpoint `commercial-terms-founders-window-reaction:identity:v1`.

It writes no table. An account's opened founders window appends two events to
Commercial Terms, and a missed or doubled pair is its only way to be wrong:

1. `commercial-terms.policy-window.recorded` on the policy's window stream,
   `commercial-terms.policy-window-commercial-terms.agreement.<account>`
2. `platform-policy.document.created` on the agreement's stream,
   `commercial-terms.agreement-cag_fnd_<account>`: an active agreement at no
   sales fee for the window's dates

It decides them as the incumbent's `createAgreement` does:

- The account is the one the stream names. It must have an account page, and its
  id must make a policy key.
- An agreement whose stream already holds its document appends nothing, whatever
  an operator has since revised it to. That is what makes a replay safe.
- Another active agreement of the account whose window overlaps refuses the
  founders window, checked against the policy documents and again against the
  window stream. Windows that only touch do not overlap.
- Both events are appended at the versions that were read, with the fact's
  tenant, audit and trace, on the group's own target transaction. The events,
  the stream heads, the ledger row that records both positions and the
  checkpoint commit together or not at all.
- What the incumbent throws quarantines the account's stream on both sides: an
  account without a page, a refused id, dates that do not parse or do not end
  after they start, an overlap, or a stored event the aggregate refuses.

The plan is `command`, `created` and `Command::decide` in `src/lib.rs`; the reads
and the appends are in `src/postgres.rs`. Its settings are checked against the
worker-graph contract and `context.json`, and its statements against the
incumbent's text.

## Differences from the incumbent

- An account's page is written by another group,
  `commercial-terms-account-projection`. Identity commits a new founder's
  account and its window together, so this group can read the window before that
  one has written the page. The incumbent then quarantines the account, whose
  founders agreement waits for an operator's retry. Here the group waits: it
  quarantines a missing page only once the accounts group's checkpoint has
  reached the window, and until then rolls back and applies the fact again.
- A stream that moved between the read and the append rolls the page back, and
  the group reads and decides again. The incumbent tries five times and then
  quarantines.
- A lost connection or a lock or statement timeout is retried in the same way.
- Times are read in the forms producers write. Another form that JavaScript
  would read, a time that is not text, a window record without a text document
  id, and an event of the old schedule or agreement shapes in an order no writer
  appends stall the group. None is quarantined and nothing is appended.
- The commit notifications for the wake relay, one for each stream, are sent
  only when the worker says its own Commercial Terms event store would send
  them. The host takes that decision beside the group's socket as
  `NATIVE_HOST_FOUNDERS_WINDOW_WAKES`. It is not attested: it changes when a
  consumer hears of an event, never what is stored.

## Evidence and cutover

`founders-window-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and agreement services on
separate schemas of one disposable database. It compares every column of the
target's events except the ids and times each appender makes for itself, the
stream heads, the row count of every table, the ledger, the checkpoint and the
quarantine.

A census into an empty target has no account pages, so it can only show that
each stored window is read and then refused for want of one. Before cutover,
confirm that the incumbent's group has no blocked stream.

The target role needs SELECT on `commercial_terms_account_pages` and
`platform_policy_documents`, SELECT and INSERT on `event_store_events`, SELECT,
INSERT and UPDATE on `event_store_streams` and USAGE on the events' position
sequence, beside the grants every group needs.