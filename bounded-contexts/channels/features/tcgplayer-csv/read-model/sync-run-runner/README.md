# TCGplayer Sync Run projection runner

The opt-in `native-postgres` feature runs one leased pass of
`tcgplayer-csv-projection` (source and target Channels, subscription
`channels.tcgplayer-csv-projection` version 1, revision 1, checkpoint
`tcgplayer-csv-projection:channels:v1`), its leased truncating recovery and the
operator's blocked-stream retry. Its settings are checked against Channels'
worker-graph contract and `context.json`, its statements and binds against the
incumbent's text, and its decoding rules against digests of the incumbent's
source. The host serves it as the `sync-run` group, off unless the worker lists
it.

The shared runner owns the sessions, lease, transaction, application ledger and
quarantine. Each of the four `channels.tcgplayer-sync-run.*` facts passes the
incumbent's `channelSyncRunEventCodec` and becomes the statements of
`buildTcgplayerCsvProjectionHandlers` on `channel_sync_runs` and
`channel_sync_run_rows`, in the pass's transaction:

1. `composed` and `connector-bound` insert the run and then its members.
2. `transitioned` moves the run to its next state with the evidence recorded.
3. `move-admitted` records the run's one Live move.

The API writes these rows inline, with the append or just after it, so in
service a fact usually finds its work done. An insert that writes nothing
requires the stored run to have this reservation, member count, member digest
and version or a later one. A change that writes nothing requires the stored
version to be this one or later. Anything else quarantines the stream on both
sides. The digest is the incumbent's `digestChannelSyncRunMembers`: SHA-256 over
the members as JavaScript serializes them with keys in code point order, where
array-index keys still come first.

The codec's refusals quarantine the stream on both sides. As there, a refused
member's listing, basis and target fields and any member's condition are not
checked; PostgreSQL reads whatever they hold. The decoder is `plan` in
`src/lib.rs`; the statements run in `src/postgres.rs`.

`context.json` resets the group by truncating both tables. The imported
inventory snapshots, the Staged header pin and the manual sync recovery rows are
not the group's and survive it. A foreign key onto either table from outside the
group refuses the native truncate, where the incumbent would reset the
referencing table's group with it. No such table exists today.

## Differences from the incumbent

- A time that ends in `Z` or an offset but is outside the forms the shared
  `Date.parse` evaluates stalls the native group when nothing else refuses the
  fact. That includes malformed times. The incumbent applies the ones V8 reads,
  such as `2026-12-01T24:00:00Z` or a date without a time, and quarantines the
  stream for the ones V8 does not, such as `soonZ` or an offset of `+99:99`.
  This side does not guess which is which: V8's legacy parser also reads texts
  such as `(x) 1Z`, and a wrong guess would quarantine a run the incumbent
  shows. A handback lets the incumbent settle the fact either way.
- A number beyond the double range (`1e400`) in a fact payload does not parse
  here, which stalls the group until a handback. The incumbent reads it as
  infinity.
- A payload that is not an object stalls both sides: the incumbent's page read
  refuses it too.
- A quarantined fact records this runner's fixed rejection, not the codec's
  message.

Channels writes none of these shapes. The census before wiring should look for
them.

## Evidence and cutover

`sync-run-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on separate schemas of one disposable database over the same stored
facts. It compares every column of both tables, the ledger and quarantine
through every kind of run and member, runs already written inline, every
transition with its evidence, the fences, handback in both directions, truncate
and replay, operator rebuild, a foreign-key dependent, the codec's refusals and
PostgreSQL's rejections with their retries, a rebuild with blocked streams, and
an unread time that stalls the native side until the incumbent applies it. The
native checkpoint is pinned through the receipts; the two sides' checkpoints are
not compared.

Commands write these pages inline whichever side owns the group, so a lag here
does not hide a run from the seller. A truncating rebuild does: until its replay
ends, commands find no run and the open-run checks see none. Rebuild it only
with manual sync and the connector paused, as for the incumbent.
