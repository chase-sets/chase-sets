# Inventory turnaround projection runner

The opt-in `native-postgres` feature runs one leased pass of
`inventory-turnaround-projection` (source and target Inventory, subscription
`inventory.inventory-turnaround-projection` version 1, revision 1, checkpoint
`inventory-turnaround-projection:inventory:v1`), its leased truncate-and-replay
recovery and the operator's blocked-stream retry. Its settings are checked
against Inventory's worker-graph contract and the group in `context.json`.
This crate has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Like the incumbent's local subscription, a page reads the four
subscribed types only on `inventory.` streams. Each fact becomes the inserts of
the incumbent `buildInventoryTurnaroundProjectionHandlers`, in its order, with
the values node-postgres would bind, sent as text: a string as itself, a number
or boolean through `String`, undefined and null as NULL. Every insert leaves
an existing row alone.

- `inventory.item.created` inserts the item and its account, then the stock
  receipt entry when the payload carries a receipt whose quantity is not
  `<= 0`. The entry is keyed by the fact's id and carries the acquisition time
  and source only when `acquisitionOccurrence.kind` is `"occurred"`. A creation
  with `correctedFromItemId`, whatever its value, is a card that was bought
  once, as the item it was before. With `correctedFromReceipt` its entry goes
  on from that purchase: it has the named receipt, corrects the named entry and
  carries no acquisition time. Without it the item is written alone, and the
  receipt isn't looked at, so one that could not be read stops nothing.
- `inventory.item.adjusted` inserts the same receipt entry, and nothing else.
- `inventory.receipt.cost-corrected` inserts a new entry naming the entry it
  replaces, with no acquisition time.
- `inventory.external-channel-sale.recorded` inserts the sale: gross is
  `moneyToCents(unitPriceAmount)` times the applied quantity, computed exactly
  in 128 bits, and the fee is `moneyToCents(channelFeeAmount)`; either is NULL
  when its amount is absent.

The pure plan is `statements` in `src/lib.rs`, and `money_to_cents` follows
`contracts/primitives/money.ts`, including JavaScript's `trim`. The reset is
the group's default `truncate-owned-tables` over `inventory_turnaround_items`,
`inventory_turnaround_sales` and `inventory_turnaround_receipt_entries`;
Inventory links no reset to this group. The shared runner refuses the truncate
while a table outside the group holds a foreign key to any of them.

## Differences from the incumbent

- Where the incumbent's handler throws (a money amount `moneyToCents` refuses
  or that is not a string, a missing or null sale result, an applied quantity
  `BigInt` refuses when a unit price is present, a null receipt, a null
  `correctedFromReceipt` beside a receipt, or a correction without a receipt), the
  native runner quarantines the stream without writing, as the incumbent's `strict-per-stream` policy does. The
  incumbent writes an item before reading a creation's receipt; both roll that
  write back with the event.
- A payload that is not an object, an array or object member bound directly,
  an applied quantity that is a string, boolean, array or object given to
  `BigInt`, a receipt quantity that is a string, array or object compared with
  0, and an applied quantity of 2^86 or more stall the group without writing
  rather than quarantining its stream. The incumbent's page read refuses the
  first itself; it applies the others through JavaScript coercions this port
  does not rebuild, so the group needs a handback to pass them.
- A truncate refused by a foreign-key dependent stalls the recovery
  (`Error::State`) without truncating. The incumbent would reset the
  dependent's group with it.

## Evidence boundary

Unit tests check the settings against the contract and group, the statement
text against `projection.ts`, the rules of `facts.ts` by their hash,
`moneyToCents`, and the planned statements and binds. They do not establish database parity. The opt-in
[`turnaround-native-runner-parity.db.test.ts`](../turnaround-native-runner-parity.db.test.ts)
runs the native runner against the subscription Inventory's worker builds from
its handler set, and compares all three tables, the application ledger,
quarantine, generations and receipts. It covers creations with and without a
positive receipt, re-creation, a corrected card with and without the receipt it goes on
from, adjustments with absent, null and false
quantities, a correction, sales with and without amounts and with a gross past
2^53, the prefix and type filters, handback in both directions, a lost
recovery marker, an operator rebuild, a truncate refused by a foreign-key
dependent, handler throws and PostgreSQL rejections that quarantine and defer
on both sides with operator retries, array, object and coercion facts that
stall the native group until a handback, and a replay with blocked streams
that completes no rebuild on either side.

Use only a fresh disposable PG18 cluster, or PG16 (production's major) with
`INVENTORY_TURNAROUND_RUNNER_PG_MAJOR=16`. Set
`INVENTORY_TURNAROUND_RUNNER_URL` to a literal 127.0.0.1 nondefault port, with
database and disposable superuser owner both `turnaround_runner_parity` and an
independent 64-hex password. Set the database comment externally to
`turnaround-runner-parity:` followed by the fresh 64-hex
`INVENTORY_TURNAROUND_RUNNER_MARKER`. Set `INVENTORY_TURNAROUND_RUNNER_BINARY`
to the absolute path of the `turnaround_runner_parity` example built with
`native-postgres`. Destroy the cluster afterward. This does not prove managed
authority or live cutover.

## Before cutover

- Grant the native target role `SELECT`, `INSERT` and `TRUNCATE` on the three
  owned tables, and the source role read access to Inventory's event store.
- Census stored Inventory sale and stock facts for non-object payloads, array
  or object members, string applied or receipt quantities, and amounts
  `moneyToCents` refuses: the first three stall the native group, the last
  quarantines a stream on both sides.
- Host the runner, then enable it in staging and production through the same
  census, canary and handback steps as the Discovery groups.
