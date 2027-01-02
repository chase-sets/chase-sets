# Channels drift reconciliation runner

The opt-in `native-postgres` feature runs one pass of `channels-drift-reconciliation`,
the worker job that compares what a seller's channel shows with what Chase Sets wants
of the listings it put there. It runs on the shared runner's `run_steps_fenced` under the
job's own lease and schedule row, so it and the TypeScript worker never run the job at
the same time. The native host runs it when `WORKER_NATIVE_JOBS` names it, as
staging's and production's workers do. It reads the Live exports a seller's connector already sent and contacts
no provider.

## A pass

A pass first takes what earlier runs left to the health of their connections. Then up to a
hundred connections whose turn has come get a run each, one after the other, and what those
runs left is taken to their health too. One connection that fails keeps no other from its
turn. When the health of a connection cannot be told something now, what later runs left for
it waits too, and the other connections are told theirs. One that contradicts what the run
said before is named and not told again.

A run has four parts:

1. **Claim.** The connection's health is judged under the policy there is now, because a
   failed one holds its channel. Then the run takes the connection for half an hour, in
   its history and its row together. A run whose half hour is over is ended first, as one
   that found nothing.
2. **Evidence.** The newest two Live exports count when their times are known, in order and
   recent, and when they still have all their rows. Otherwise there is nothing to compare
   with, and a finding says what is wrong with their times. Only TCGplayer's listings can
   be compared. A run of another channel ends as `bounded-unknown`, and as `held` while
   nothing may be sent there.
3. **Listings.** They are compared a thousand at a time with the export and with what the
   seller's extension changed since. A listing that an export showed just as Chase Sets
   wanted it was never sent. It counts as put there with the values it had then, until a
   run writes something for it, where the extension's clock may be five minutes ahead. That
   finding explains no drop of a quantity. What differs is kept for the seller, who can
   keep what the channel shows or have Chase Sets send its own again
   (`chase-sets-channels-desired-state-runner`). A quantity that fell between the two
   exports without a recorded sale is a finding, and so is a listing Chase Sets put on
   the channel that nothing here is linked to any more.
4. **End.** The run's result, the differences that are open, what it tells the health, its
   metrics and its events commit together. The `finished` event holds the differences that
   are open. When they are more than one event may hold, `drift-changed` events before it say
   which of them changed since the last run. The next run is due after the policy's cadence.

The result counts the connections whose turn had come (`due`), those whose turn passed
without a failure (`ran`), and the runs that ended (`acted`).

## Grants

The host names one database beside the control plane, Channels'. The parity spec grants
exactly these:

- Channels: SELECT on `channel_connections`, `platform_policy_document_history`,
  `channels_channel_listing_links`, `channels_listing_publication_facts`,
  `channel_inventory_snapshots`, `channel_inventory_snapshot_rows`, `channel_sync_runs`,
  `channel_sync_run_rows`, `channel_order_observations`, `channel_order_lines` and
  `channel_missed_sale_gaps`; SELECT and UPDATE on `platform_policy_documents`, whose lock
  needs it, and on `channel_drift_decisions`; SELECT, INSERT and UPDATE on
  `channel_reconciliation_state`, `channel_reconciliation_items`,
  `channel_reconciliation_findings`, `channel_reconciliation_health_observations`,
  `channel_connection_health`, `channel_connection_attention`, `channel_outbound_lanes`,
  `channel_outbound_operations`, `event_store_streams` and
  `event_store_aggregate_snapshots`; SELECT and INSERT on
  `channel_reconciliation_attention_resolutions`, `channel_health_observations` and
  `event_store_events`; INSERT on `channel_reconciliation_metrics`; and USAGE on
  `event_store_events_global_position_seq`.
- Control plane: SELECT, INSERT, UPDATE and DELETE on `platform_control_leases` and
  `platform_control_lease_fencing_tokens`; SELECT, INSERT and UPDATE on
  `platform_scheduled_runners`.

## Differences from the incumbent

- A pass is stopped at 60 seconds and a statement after ten. It begins no run after its
  first 20 seconds, except its first, and what it did not come to is due again in the next
  pass. A run goes on to no further page after 35 seconds, be it of listings or of
  what they are compared with. It then ends as `bounded-unknown`. If it had read its
  exports, they still count as usable for the connection's health, which the next pass
  tells of them. If it had not, or a statement was stopped while it read them, its health
  is told nothing. A listing the seller asked to have sent again, and that the
  run did not come to, waits for the next run. The incumbent has no such limits.
- Telling a connection's health something and noting that it was told are one transaction.
- A pass names each connection whose run failed and each result a connection's health
  refused, with a fixed code, and is recorded as completed.
- A run that another one overtook sends nothing again either.
- A seller's answers and the events that say so are read in one statement, so one given
  meanwhile cannot make them look unlike.
- One statement writes the findings of a page, and one those of all listings without a
  link. The incumbent writes each by itself, and commits each of the latter.
- A host with a commit wake context is told of the events of a run too. The incumbent wakes
  nobody for them, so their readers find them at their next poll.

What a run finds, what it keeps and what it queues is as the incumbent has it, so both
leave the same rows.

## Seller data

An export holds what a seller has for sale, with prices and quantities. No error or log
line of this crate carries a value from one.

## Evidence and cutover

`../../tests/drift-reconciliation-native-runner-parity.db.test.ts` runs the example binary beside the
worker's own scheduled runner, each over its own copy of Channels' and the control plane's
deployed schemas in one disposable database. After every turn it compares every table of
Channels, the stored events with their contexts, and the schedule rows, and the receipts at
its end name what each turn did. It covers:

- listings that agree and differ, what the seller answers, what then changes, and requests
  to send a listing again that wait for something else to be sent
- changes the seller's extension made, before, at and after the export's time
- listings found in place: edited since, changed here since and then found again or proven,
  within and past the five minutes, under another identity than an older change, a run or a
  file had, sold out here and back in stock there, and quantities that fell since
- quantities that fell with and without a recorded sale
- listings without a link, with a link that moved, with two links, of another seller, in
  another currency or withdrawn
- exports that are missing, old, of an unknown or future time, out of order, incomplete or
  not of what is Live
- connections that are paused, held by an operator or by their health, not set up, ended or
  of another channel, and policies that are strict, older, unreadable, drafts or over
- runs whose half hour is not over, whose last state was lost, and whose history does not
  fit; a write refused in each part of a run; and an answer, another run, a lost lease and a
  lost session while one waits
- health that cannot be told yet, is refused, or contradicts what was told before
- hundreds of differences, which take several events, and a history of those read again
- more than a hundred connections, more than a thousand listings, a database that is slow
  or does not answer in time, and both runtimes at once over the same database

The unit tests pin the incumbent's statements, schedule and decisions, and compare the pure
rules with answers taken from the incumbent.

Cutover needs Channels' binding and the grants above.
