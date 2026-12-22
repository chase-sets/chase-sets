# Fulfillment channel record projection runner

The opt-in `native-postgres` feature runs one leased pass of
`fulfillment-channel-record-projection` (source and target Fulfillment,
subscription `fulfillment.fulfillment-channel-record-projection` version 1,
revision 1, checkpoint `fulfillment-channel-record-projection:fulfillment:v1`,
streams under `fulfillment.`), its leased replay-only recovery and the
operator's blocked-stream retry. Its settings are checked against
Fulfillment's worker-graph contract, `context.json` and the runtime's handler
set, and its statements and binds against the incumbent's text. The host serves
it as the `channel-record` group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the statements of the incumbent
`buildChannelRecordProjectionHandlers` or
`buildChannelPackageProjectionHandlers`, in the pass's transaction, over the
passthrough payload:

1. `fulfillment.channel-fulfillment-record.created` upserts the record's tenant
   and seller, then writes its pick summary. The tenant is the stored fact's.
   A second creation under another tenant or seller quarantines the record.
2. The pick summary is SQL over the record's own stored facts, read from the
   target database's `event_store_events`. It joins a snapshot's parts, checks
   their digest and keeps address-free order and line facts. It writes only a
   missing summary or one a repair marked failed.
3. `...record.quarantined` marks the record quarantined and keeps its rows.
4. `fulfillment.channel-package.packed` upserts the package page. The page is
   `packed` only for `mode` `all`, and the member JSON is built as the
   incumbent builds it. An older package version is passed over.
5. `...package.dispatched`, `.write-back-recorded` and `.write-back-retry-queued`
   update the page only from the version before theirs.

Each bind is node-postgres's text: a number through `String`, undefined and
null as NULL. PostgreSQL's permanent rejections, and a packed fact whose
members the incumbent's handler cannot map, quarantine the stream on both
sides and write nothing. The plan is `plan` in `src/lib.rs`; the statements run
in `src/postgres.rs`.

`context.json` resets the group by replay only, so a rebuild re-applies each
fact over the kept rows and truncates nothing. The version guards leave a
package page as it was, and a record keeps the summary it has.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a bind that is an array or object (node-postgres sends a PostgreSQL array
  literal or `JSON.stringify` text), or a packed line whose id is one;
- a number beyond the double range (`1e400`) in a fact payload, which does not
  parse.

Fulfillment writes none of these. The census before wiring should look for
them.

## Evidence and cutover

`channel-record-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column, the ledger and quarantine through
whole and split snapshots, a wrong digest, another seller, a cancelled record,
quarantine before and after creation, another tenant, a package's lifecycle,
the version guards, the filters, handback in both directions, a replay over
kept rows, operator rebuild, PostgreSQL rejections and handler throws with
their retries, and the stalls. The native checkpoint is pinned through the
receipts; the two sides' checkpoints are not compared.

The target role needs `SELECT` on `event_store_events` for the pick summary,
besides the source role's own read. A record fact reaches the summary query
only after its transaction commits, so its snapshot parts are visible.

This group is not the only writer of the record table. The API applies the
same record handlers as it stores a record (`api/runtime.ts`), and the pick
queue repairs missing summaries and marks the ones it cannot rebuild
(`read-model/pick-queue.ts`). Both keep working beside either runner. The API reads the record table to authorize postage and the
package page to show and continue a package, so a stall or handback lag delays
a package's next step.
