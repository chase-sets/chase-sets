# Channel connection projection runner

The opt-in `native-postgres` feature runs one leased pass of
`channel-connection-projection` (source and target Channels, subscription
`channels.channel-connection-projection` version 1, revision 1, checkpoint
`channel-connection-projection:channels:v1`), its leased truncating recovery
and the operator's blocked-stream retry. Its settings are checked against
Channels' worker-graph contract and `context.json`, and its statements, binds
and decoding rules against the incumbent's text. The host serves it as the
`channel-connect` group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the five `channels.connection.*` facts passes the
incumbent's `channelConnectionEventCodec` and becomes one statement of
`buildChannelConnectionProjectionHandlers` on `channel_connections`, in the
pass's transaction:

1. `connected` upserts the connection in setup, without a credential or
   bindings. `created_at` keeps the fact's text and `created_at_instant` is
   PostgreSQL's reading of it.
2. `activated` sets the credential reference and the storage location bindings.
3. `paused` and `resumed` set the status; `disconnected` also clears the
   credential reference and bindings.

Each statement carries the incumbent's `last_stream_version` guard and binds
the event's recorded time. A status for a connection the page does not hold
writes nothing.

The codec refuses, and so quarantines the stream on both sides, a missing,
extra or mistyped member, an id outside 1 to 128 Unicode scalars, a provider
key that is not lower-kebab, an unknown environment, a time without a zone or
that V8's `Date.parse` does not read, an untrimmed, oversized or secret-shaped
credential reference, and bindings that are empty, more than 200, repeated or
without a non-negative safe revision. `Date.parse` takes any day from 1 to 31
whatever the month, so PostgreSQL refuses a time such as `2026-02-31T00:00:00Z`
instead; that quarantines the stream on both sides too. The decoder is `plan`
in `src/lib.rs`; the statement runs in `src/postgres.rs`.

`context.json` resets the group by truncating `channel_connections`. A foreign
key onto it from a table outside the group refuses the native truncate, where
the incumbent would reset the referencing table's group with it. No such table
exists today.

## Differences from the incumbent

- A number beyond the double range (`1e400`) in a fact payload does not parse
  here, which stalls the group until a handback. The incumbent reads it as
  infinity, which its codec refuses, and quarantines the stream.
- A payload that is not an object stalls both sides: the incumbent's page read
  refuses it too.
- A quarantined fact records this runner's fixed rejection, not the codec's
  message.

Channels writes neither shape. The census before wiring should look for them.

## Evidence and cutover

`channel-connection-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column, the ledger and quarantine through
every statement, the version guards across streams, the filters, handback in
both directions, truncate and replay, operator rebuild, a foreign-key
dependent, the codec's refusals and PostgreSQL's rejections with their retries,
and a rebuild with blocked streams. The native checkpoint is pinned through the
receipts; the two sides' checkpoints are not compared.

The page gates every channel surface: connector feeds, liveness, attention and
outbound sync read a connection's account, provider and status from it, and
some lock its row while they write. A stall or a handback lag delays a new or
paused connection taking effect there, so cut it over with the runbook's
readiness fingerprint and handback rehearsal, and check that a pause reaches the
page.
