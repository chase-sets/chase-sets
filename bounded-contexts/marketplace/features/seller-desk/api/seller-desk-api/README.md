# Seller desk API

What waits for a seller, as one list, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md):
`GET /api/marketplace/account/seller-attention-queue`.

The route is one of Marketplace's. It has a crate and a mount of its own because it asks the crates of
Fulfillment, Channels, Inventory, Pricing and Settlement too, and some of those need Marketplace's own crate.

The TypeScript route stays, and answers until `PLATFORM_API_NATIVE_CONTEXTS` names `seller-desk`, which no
environment does: a host without the settings of the carrier's account hands every request on. It can be named with or
without `marketplace`.

## What is told

A caller needs `inventory.view`, `listings.view`, `offers.view`, `fulfillment.view`, `payouts.view` and
`channels.view`, all of them. These sources are read for the caller's account:

| Source | What waits | Read by |
| --- | --- | --- |
| `fulfillment-ship-by` | shipments that are not on their way | `command_center.rs` of [Fulfillment](../../../../../fulfillment/features/shipments/api/fulfillment-api/README.md) |
| `fulfillment-channel-orders` | orders of other channels to buy a label for, to put right first, or to mark shipped | `for_attention.rs` there |
| `inventory-resolution` | files with rows that only the seller can put right | `for_attention.rs` of [Inventory](../../../../../inventory/features/inventory-items/api/inventory-api/README.md) |
| `settlement-blocked-payout` | payouts that failed or are held up | `payouts.rs` of [Settlement](../../../../../settlement/features/payouts/api/settlement-api/README.md) |
| `channel-action` | connections with a problem, a change at the channel, an order or a sync by hand | `attention.rs` of [Channels](../../../../../channels/features/connections/api/channels-api/README.md) |
| `pricing-repricing` | what stops or limits automatic prices | `attention.rs` of [Pricing](../../../../../pricing/features/repricing-policies/api/pricing-api/README.md) |
| `offer-response` | offers on a product the seller has on sale | `sources.rs` |
| `listing-action` | listings that are not on sale until the seller does something | `sources.rs` |

`queue.rs` puts what they have in one order: the most urgent first, then by source, then what has waited longest.
It counts the items by urgency and by source. `dispute-response` is counted too, and nothing fills it yet.

1. All sources are read at once. One that cannot be read is told as `unavailable`, and the others are told as
   they are. Its reason is `source unavailable`, or `source returned a non-conforming item` where a row of the offers,
   listings or imports does not say since when it waits. A time of another source that cannot be read may make that
   source unavailable. The log says more (`seller-desk.source-unavailable`).
2. The orders of other channels are given up after five seconds.
3. The whole request goes to the TypeScript API when only that can count the orders of other channels: when one of
   them has to be prepared first, or when this host does not know the carrier's account, since a test label does not
   hold back an order that needs a real one.
4. While they are counted, a place that a finished purchase of a combined order left open is closed, as on the
   shipping page. Doing so twice changes nothing.
5. More than 250 open payouts are too many to look through, and then none is told.
6. A read after a write waits for all of Marketplace's projections, in Marketplace's database. So does the TypeScript
   API when `Chase-Sets-Read-Target-Context` names `marketplace`, as the seller's app does. When it names no context
   there, that API waits for those of every context under this prefix.

## What agents read

At `/mcp`, `agents.rs` answers `marketplace.get-seller-attention-queue` with the list of the route. The
[host](../../../../../../deployables/platform-api/native/README.md#what-agents-find) decides who may call it, and answers
it only while that route is native.

1. It needs the permissions of the route without `channels.view`, for which there is no scope an agent could be
   granted. Who lacks it is told nothing of `channel-action`, and who lacks `pricing.view` nothing of
   `pricing-repricing`. Those sources are not read then, and are told as `unavailable` with the permission that is
   missing.
2. `reasonCode` of a source without items is `permission-required`, or `read-failed` where asking again can help. No
   other word is said of why it could not be read.
3. It tells the 100 most urgent items. The counts have the others too.
4. Where only the TypeScript API can count the orders of other channels, the whole call is sent on to it, and is kept
   and counted there.

## Settings and database access

The host reads the databases of Marketplace, Catalog, Channels, Fulfillment, Inventory, Ordering, Pricing and
Settlement, besides what every context needs. The carrier's account is told by `EASYPOST_API_KEY`,
`EASYPOST_API_BASE_URL` and `EASYPOST_MODE`, which have to be those of the TypeScript API. Nothing here asks the
carrier, and no log line or answer has a value of one.

The login needs `SELECT` on what the crates above read for these rows, as their READMEs list it, and on
`marketplace_offer_pages`, `marketplace_listing_pages`, `marketplace_account_pages` and
`marketplace_offer_seller_declines`, and on what tells how far Marketplace's projections are, as every read of
Marketplace needs it. In Fulfillment's database it needs `UPDATE` on
`fulfillment_postage_label_operations` too, for point 4.

## Proof

`deployables/platform-api/__tests__/native-seller-desk-parity.test.ts` sends the same requests to the TypeScript API
and to this host in front of a second one, on two copies of the same databases, and compares status, headers and
body. `native-agent-seller-attention-parity.test.ts` does so for the agents' tool, and compares what both keep of its
calls. `incumbent_tests.rs` fails when the TypeScript that this follows changes.
