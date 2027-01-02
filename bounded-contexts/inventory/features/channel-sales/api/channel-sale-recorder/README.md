# Inventory channel sale recorder

Records a sale a seller made on another channel, as Inventory's
`createInventoryExternalChannelSaleRuntime` does. It is a library: the native jobs
that read a channel's orders call `postgres::record` in a pass of their own, on the
shared runner's `Steps`. It has no lease, checkpoint, schedule or entry point.

A sale has a key: the provider, the seller's connection and the order line. One key
is one sale. `record` answers with the committed sale, by this command or by the
same one before, or says that the key is another sale's.

`postgres::cancel` records that the channel cancelled a sale, as Inventory's
`cancelExternalChannelSale` does, so that Marketplace can give the units back to the
listing they came from. See below.

A command can say which listing the channel sold it from. The change of the item's
stock then names the listing, the sale and when it was sold, so that Marketplace can
take the units off that listing. The listing is no part of the sale: a retry that
names another one, or none, is the same sale. It is kept beside the command in the
pending evidence, where the first one given stays.

The caller gives the command and nothing else. Every event is written for the
command's account, in the tenant Inventory keeps its items in (`tnt_identity`), by
`usr_channels_worker`.

A sale takes three steps:

1. In a transaction of its own, it looks for the key's stream. If there is none it
   writes the command down as pending evidence, under the lock of the item's stock.
   From then on no repricing request can reserve that stock before the sale is in.
2. In a second transaction, it takes what the active holds leave out of the item's
   stock. When they leave nothing, a claim moves the item's stream instead, so no
   hold can take the same stock meanwhile. Units that are not there are written
   down as a hold collision, with the orders the holds protect. The sale's own
   event, the end of the evidence and the journal row commit with it.
3. When the second transaction fails or is refused, it looks for the stream once
   more, since another worker may have recorded the sale or this one's end may be
   unconfirmed. It never writes again. A drain is the exception: it ends at once.

A sale Inventory does not take as things are is `Stop::Refused` with one of these
codes, and nothing of it is written but its evidence:

- `sale-evidence-reused`: the evidence under this key is another command's. In this
  case the earlier evidence stays.
- `item-not-found`: Inventory has no such item for the account.
- `stock-history-unavailable`: the history of the item or of one of its holds does
  not read as one.
- `storage-location-mismatch`: the item is kept at another location.
- `protected-orders-invalid`: the orders the holds protect cannot be named.
- `corrected-too-often`: the card was corrected more than 20 times since the item that
  was named. See below.

A caller that keeps no code turns a `Stop` into the shared runner's `Error`, where a
refusal is `Error::Handler`.

## A corrected card

When a seller corrects a graded card's details, its item is left empty and the card
becomes another item. A channel can report a sale of it afterwards that still names the
first item. Where that one is empty and its last change says which item the card became,
the sale takes its stock there, over at most 20 corrections. A card that came back to the
first item is that item's again.

The location, the holds, the stock change or claim and the collision are then those of
the item the card is now. The sale, its evidence, its fingerprint and its journal row keep
the item that was named, so the same command is the same sale. The item's events are read
once, for where the card is and for its stock, so a correction that commits in between is
a conflict like any other change.

## A cancelled sale

`cancel` takes the account and the sale's key. It writes one
`inventory.external-channel-sale.cancelled` event to a stream of its own, because the
sale's stream holds one event for every reader of it. The event names the sale, the
listing, the stock change with its position, and the item that change is of. The stock
itself is not changed.

Nothing is written, and the call succeeds, when Inventory never recorded the sale, when
the sale took nothing out of stock, when its stock change names no listing, or when the
cancellation is there already. A caller can therefore repeat it after any stop. When the
append fails, the stream is read once more, since another try may have been first.

A sale's history that is not one sale of the account is
`Stop::Refused("sale-history-unavailable")`.

## Stock counts

`postgres::stock_count` is `readInventoryStockCount`: when an item's stock was last
counted, and last corrected by hand. Changing a card's details is neither. A card is
followed to the item it is now, as a sale follows it, and a correction by hand or a file
with the exact quantity of any of those items counts. Corrections by hand are read from
the items' events.

## Grants

The parity specs of the jobs that call it grant exactly these:

- Inventory: SELECT on `inventory_items`, `inventory_import_batches` and
  `inventory_import_batch_rows`; SELECT, INSERT and
  UPDATE on `inventory_item_adjustment_idempotency`,
  `event_owner_stream_inbound_evidence`, `event_owner_stream_invalidations` and
  `event_store_streams`; SELECT and UPDATE on `event_owner_stream_reservations`;
  SELECT and INSERT on `event_store_events`; and USAGE on
  `event_store_events_global_position_seq`.
- Marketplace, for how a repricing request that reserved the stock ended: SELECT on
  `event_configuration_store_identity`; SELECT and UPDATE on
  `event_request_terminals`.

## Differences from the incumbent

- A key that is another sale's and a stream whose history is not one sale are the
  same answer. The incumbent has a different answer for each.
- After any failure the sale is looked for again. The incumbent looks only after a
  concurrency conflict, or once it had built the sale's event.
- The journal row is written once, completed, in the sale's transaction. A row that
  is there as `in_progress` is completed as the incumbent completes it.
- Holds of the same millisecond are named in a collision in the order of their ids'
  bytes. The incumbent's order for them is the locale's.
- A `soldAt` before the year 1000 is refused.

As with the incumbent, a sale whose item changed meanwhile is not tried again here:
the caller gets an error, and its next pass records the sale.

## Evidence

The unit tests compare the key, its digest, the command's fingerprint and every
event with the incumbent's own for the same input, and pin its statements and
decisions. Against a database it is proven through its callers, first by
`tcgplayer-orders-native-runner-parity.db.test.ts` in Channels. That spec includes
sales in full, in part and of nothing left, protected orders, a key that is another
sale's, stock that a repricing request reserved, a failure on each side of the
sale's commit, and both runtimes selling the same orders at once.
