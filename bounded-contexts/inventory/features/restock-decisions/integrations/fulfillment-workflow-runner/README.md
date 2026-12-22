# Inventory fulfillment workflow runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of two Inventory groups, on the
shared runner's `run_fenced`, `recover_fenced` and `retry_fenced`:

| Host group         | Projection                                      | Reset                   | Order |
| ------------------ | ----------------------------------------------- | ----------------------- | ----- |
| `returned-stock`   | `inventory-fulfillment-restock-workflow`        | `truncate-owned-tables` | 30    |
| `recovered-intake` | `inventory-fulfillment-recovered-item-workflow` | `replay-only`           | 31    |

Both read Fulfillment. Each holds the group lease
`projection-group:inventory.<projection>` and the checkpoint
`<projection>:fulfillment:v1`.

- `returned-stock` keeps `inventory_fulfillment_shipment_sources`, the order and
  seller of each created shipment. When a shipment comes back, each confirmed
  reservation of that order and seller opens a restock decision
  (`inventory.restock-decision.pending`), which the seller answers later. An item
  whose decision was opened before for the same stock, by an earlier return or by
  a cancellation after dispatch, gets no second one.
- `recovered-intake` creates one recovered item
  (`inventory.recovered-item.created.v1`) for each package a facility takes in. An
  intake told of again appends nothing.
- Each fact is appended at the version of the stream that was read, with the
  applied fact's tenant, audit and trace, on the group's own target transaction.
  The fact, the stream head, the shipment row, the ledger row and the checkpoint
  commit together or not at all.
- What the handler or the command throws quarantines the source stream on both
  sides, and takes back whatever the same fact had already appended. That
  includes a return of a shipment nobody saw created, a reservation whose
  quantity differs from the decision its item already has, and an intake whose
  item was given another source since.

The incumbent registers both as projections whose handler appends, not as
reactions. The groups therefore signal (`Projection::SIGNALS`) and apply up to
100 facts to a transaction, and their ledger records no output position.

The plan is `created`, `Reservation::mark` and `Intake::create` in `src/lib.rs`;
the reads and the append are the shared runner's `target_stream` and
`postgres::append`.

## Differences from the incumbent

- A decision or item stream that moves between the read and the append is
  transient: the page rolls back, nothing is quarantined, and the same pass
  applies the fact again over the moved stream. The incumbent quarantines the
  source stream on the first such race.
- A shipment's id, order, account or time, or an intake's facility or station,
  that is not text stalls its group. The incumbent turns one into text. An intake
  without a facility or station stalls too, where the incumbent writes
  `undefined` into the location. Fulfillment writes none of these.
- An intake's receipt time is kept as it was written unless it is blank.
  Fulfillment has already put it through the same `Date.parse` check the
  incumbent repeats, so nothing stored fails that.
- The item's and the decision's own streams are trusted to hold what Inventory
  writes there. The incumbent also throws on an event of a recovered item whose
  evidence is not a list.
- The commit notification for the wake relay is sent only when the worker says
  its own Inventory event store would send one. The host takes that decision
  beside each group's socket as `NATIVE_HOST_RETURNED_STOCK_WAKES` and
  `NATIVE_HOST_RECOVERED_INTAKE_WAKES`. It is not attested: it changes when a
  consumer hears of an event, never what is stored.

## Evidence and cutover

`fulfillment-workflow-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's own subscription runner and Inventory services on
separate schemas of one disposable database. It compares every column of the
target's events except the ids and times each appender makes for itself, the
stream heads, the shipment rows, the row count of every Inventory table, the
ledgers, the checkpoints and the quarantine through:

- a return of two items and of one item reserved twice, beside a released
  reservation, another seller's and an order that holds nothing
- an intake with discrepancies and one without, each told of twice
- a traced and an untraced fact, and the commit notifications each sends
- handback in both directions
- a lost recovery marker and an operator's rebuild
- a cancellation that opens the same decision under the command, and a ledger
  write that fails after the append and rolls it back
- the values that stall a group, and their repair
- the rejections, a retry that is still blocked, and ones that decide once the
  shipment, the stock or the evidence is there, with the fact deferred behind it

**A replay is not free of effects, on either side.** It opens no decision and
creates no item twice, but it decides every return over the reservations that are
confirmed by then. One that was confirmed after its order came back gets a
decision the seller must answer. It also quarantines the intake of every item
whose source was corrected since, and a return whose order reserved a different
quantity of the item after its decision was opened. Either stops the rebuild from
completing. Before a cutover, a rebuild or a restored checkpoint, count the stored
`inventory.recovered-item.source-corrected.v1` facts. A missing generation row
starts a replay, so confirm both groups' are `active` first.

A census into an empty target proves nothing here, because the reservations and
the streams the commands read are missing there. Before cutover, confirm neither
group has a blocked stream.

The target role needs SELECT and INSERT on `event_store_events`, SELECT, INSERT
and UPDATE on `event_store_streams`, USAGE on the events' position sequence,
SELECT on `inventory_reservation_pages`, and SELECT, INSERT, UPDATE and TRUNCATE
on `inventory_fulfillment_shipment_sources`, beside the grants every group needs.
