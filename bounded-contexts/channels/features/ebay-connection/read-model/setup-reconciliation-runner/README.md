# eBay seller setup projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`ebay-seller-setup-reconciliation` (source and target Channels, subscription
`channels.ebay-seller-setup-reconciliation` version 1, revision 1, checkpoint
`ebay-seller-setup-reconciliation:channels:v1`) on the shared runner's
`run_fenced`, `recover_fenced` and `retry_fenced`. Its settings are checked
against Channels' worker-graph contract and `context.json`, and its statements
and rules against the incumbent's text.

A seller's eBay setup is checked again a day after it takes effect. This group
keeps when that is due, in `channels_ebay_setup_cycles`, one row for each setup
a seller selected, and `channels_ebay_setup_lifecycle`, one row for each eBay
connection. The scheduled runner that claims a due cycle and calls eBay stays
with the incumbent, and shares both tables with this group.

Each fact names a connection and is then joined to that connection's own
stream, not read alone:

1. The connection's row in `event_store_streams` is locked, which holds its
   writer off until the page commits. Its first fact must open an eBay
   connection for the account that recorded it, and its latest says whether it
   has ended. Anything else writes nothing.
2. A connection that has ended is marked so and its open cycle is retired,
   whatever the fact was.
3. `selected` opens the next cycle and retires the one before it. An older
   setup than the latest opens retired, and the latest again changes nothing.
4. `activated` anchors the connection on its first activation, cut to whole
   milliseconds as the incumbent's `Date` cuts it, and arms the open cycle a day
   after the later of the two.

The group resets by replay only, so its rows outlive a rebuild. That keeps the
scheduled runner's claims and results. A replay arms a cycle again when the
scheduled runner had left it with nothing due, and opens a lost older cycle
retired. The incumbent does both.

The codecs refuse, and so quarantine the stream on both sides, a selection with
a missing, extra or mistyped member, a generation that is no safe positive
integer, other than the three policy types once each, an id that is empty,
longer than 256 UTF-16 units or holds a C0 control, a fingerprint that is not
`v1:` and 64 lower-case hex digits, and other than 1 to 200 distinct location
pairs. A connection fact passes the connection runner's own codec. A connection
whose opening fact the codec refuses quarantines the stream of whichever fact
joined it.

The plan is `plan` in `src/lib.rs`; the join and the statements are in
`src/postgres.rs`.

## Differences from the incumbent

- A pass waits at most five seconds for a connection another writer holds, then
  gives up and leaves the fact for the next pass. The incumbent waits as long
  as its writer does. The usual holder is the scheduled runner, which keeps the
  connection's row locked while it reads the seller's setup from eBay, up to its
  60-second claim. A fact for that seller then refuses the whole page, up to 100
  facts across connections, until the check ends. Nothing is blocked, and the
  next pass applies the page.
- A first activation before 1970 stalls the group. No fact is that old.
- A number beyond the double range (`1e400`) in a fact payload does not parse
  here, which stalls the group until a handback. The incumbent reads it as
  infinity, which its codec refuses, and quarantines the stream.
- A quarantined fact records this runner's fixed rejection, not the codec's
  message.

Channels writes none of these shapes. The census before wiring should look for
them.

## Evidence and cutover

`ebay-setup-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts, with both targets reading one event store. It compares every
column of both tables, the ledger and the quarantine through selection and
activation in either order, reselection before and after activation, a repeated
activation with microseconds, connections that ended, are not eBay's, are
another account's or never opened, facts on streams they do not name, handback
in both directions, a replay over claimed, settled and lost cycles, an operator
rebuild, a connection its writer holds, the codecs' refusals with their retries,
a repaired opening fact, and a rebuild with blocked streams.

The target role needs SELECT on `event_store_events`, SELECT and UPDATE on
`event_store_streams` for the row lock, and SELECT, INSERT and UPDATE on both
tables, beside the grants every group needs. It appends no event.

The handler reads the connection's history from its target, so the census copies
every connection stream into its disposable target before it rebuilds this
group. The copy is complete before the first fact is applied, so an ended
connection retires its cycles from its first fact on, as in any replay.

The group is `requiredDuringBootstrap` in `context.json`, so the TypeScript
deploy bootstrap still drains it under the same lease after a cutover.
