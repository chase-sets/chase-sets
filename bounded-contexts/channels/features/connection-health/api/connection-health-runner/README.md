# Channels connector liveness

The opt-in `native-postgres` feature runs the worker's
`channels.connector-liveness-sweep` job. It is the incumbent
`sweepConnectorLiveness`:

- A connection whose paired connector missed a whole poll window gets an open
  `connector-liveness` reason, which pauses its work.
- The reason closes once the connector polls again, or its pairing changes or ends.

Each change writes the health row, the health observation and the attention row,
and appends the health fact and any attention fact. A pass takes at most a hundred
connections of each kind, in the incumbent's order.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

## Differences from the incumbent

- Each connection is read and judged once, in one transaction that already holds
  its stream, row, authority and health. The incumbent judges it first, then takes
  the locks, reads everything again and leaves the connection to the next pass if
  anything moved. Here nothing can move in between.
- One time serves the whole pass. The incumbent reads the clock again for each
  connection, for the policy in force, the failures inside its window and the time
  of a reason judged again under a changed policy.
- A policy document that cannot be read ends the pass only when a connection is due.
  The incumbent reads the policy before it looks for one.
- The first list leaves out connections with an open reason in SQL. The incumbent
  decodes the health of each of them, so one it cannot read ends its pass there.
- A connection with a malformed stream, health or policy ends the pass at that
  connection, as in the incumbent. Those already done stay done.
- The heartbeat columns are held to their format by the table's own checks. The
  incumbent also refuses a malformed pairing or connection id there, and does so for
  every connection it listed before it judges the first.
- The shared runner bounds a pass: it starts no connection after 30 seconds, and a
  statement ends after 15. A policy being saved for longer than that ends the pass,
  where the incumbent waits. What is left runs at the next interval.
- A connection left alone (no authority, the connection projection not settled, no
  first fact, or a poll later than this pass's clock) counts as unchanged. The
  incumbent collects a reason for each, which its job drops.

## Whether health pauses outbound work

`postgres::Health::system_paused` is `readConnectionHealth(...).systemPaused` for
another job's transaction, such as a claim of outbound work. Like the incumbent it
locks the connection's stream, refuses a connection of another account or without
facts, gives a connection that may change and has no health its first one, and,
where the policy in force can be read and has changed, judges the open reasons
again and tells what changed. A policy that cannot be read judges nothing, and a
first health then carries no revision. The answer is the stored state, `failing`
or not, whatever the connection's status.

It needs the target grants below except those on `channel_connections`,
`channel_connector_liveness_authority` and `event_projection_group_generations`,
and only SELECT on `channel_health_observations`.
`../connection-health-paused-native-runner-parity.db.test.ts` asks both runtimes
about the same connections and compares their answers and what they wrote.

## Evidence and cutover

`../connection-health-native-runner-parity.db.test.ts` runs the job against the
incumbent on two copies of the deployed Channels schema. It compares the health,
observations, attention, facts and stream heads they leave, and the row count of
every table.

The target role needs:

- SELECT, INSERT and UPDATE on `channel_connection_health`,
  `channel_connection_attention` and `event_store_streams`;
- SELECT and INSERT on `channel_health_observations` and `event_store_events`, with
  USAGE on `event_store_events_global_position_seq`;
- SELECT on `platform_policy_document_history` and
  `event_projection_group_generations`;
- SELECT and UPDATE on `channel_connections`,
  `channel_connector_liveness_authority` and `platform_policy_documents`. The sweep
  writes none of the three: it locks rows of the first two and the whole third
  table, and those locks need UPDATE.

The lock on `platform_policy_documents` waits for a policy being saved and holds up
the next save until the connection's transaction ends. The incumbent takes the same
lock.

As in the incumbent, connections that stay listed but are never acted on (paused in
their stream but not yet in its projection, without a first fact, or refused as
older than their last observation) keep their place among the hundred on every pass.
Count them before the cutover.
