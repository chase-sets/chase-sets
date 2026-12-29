# Ordering API

Nine reads of an account's purchases and sales, and of the postage policies operators keep, under
`/api/marketplace`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `ordering`. Both read the same
tables, so requests may be split between them. Nothing here writes or asks another service.

| Route | Handler |
| --- | --- |
| `GET /account/purchases` | `orders.rs` |
| `GET /account/purchases/accepted-offers` | `orders.rs` |
| `GET /account/purchases/{id}` | `orders.rs` |
| `GET /account/sales` | `orders.rs` |
| `GET /account/sales/order-capacity` | `orders.rs` |
| `GET /account/sales/{id}` | `orders.rs` |
| `GET /admin/postage-policies` | `postage.rs` |
| `GET /admin/postage-policies/active` | `postage.rs` |
| `GET /admin/postage-policies/{id}` | `postage.rs` |

These are Ordering's reads but one: `GET /account/purchases/checkout/orders` is asked while a checkout
is confirmed and moves with that write. The host relays it, the writes and every other request under
`/api/marketplace`. Fulfillment's `/account/sales/shipments` and
`/account/sales/channel-shipping-preferences` are relayed by name, because `/account/sales/{id}`
would take them. Where Fulfillment is enabled and has the route, it answers.

## Who may read what

1. The first six need `orders.view` and read only what the session's account bought or sold.
   Another account's order is not found. A guest reads a purchase with `guest-checkout.manage`.
2. A buyer is not told what the seller earns, which terms applied, where the parcel starts from, or
   whether a support case holds the seller's money.
3. An order says whether its reader may review the other side. That needs `reputation.view` and
   `reputation.manage`, and is `unavailable` without them, when it cannot be read, and while the
   projection behind it is not active, is blocked or is behind Marketplace on this order. The order is answered all the same.
4. Postage policies need `postage-policies.view`.

## Settings

1. `MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL`: where the photos on an order line are served from. The
   TypeScript API falls back to its own port on a developer's machine, and this host does not.
2. `MARKETPLACE_LISTING_PHOTO_STORAGE_KIND` and `DEPLOYMENT_ENVIRONMENT`: photos kept in files are
   served from this machine only where the environment is `dev` or `local`, by name.
3. `CATALOG_ASSET_PUBLIC_BASE_URL` and `CHASE_SETS_RUNTIME_PROFILE`: in production without a storage
   kind, photos are served from where Catalog's pictures are, unless the profile is `landing`.

Without an address, or with one that is not a hosted name over https, orders are answered without
photos. The chart sets neither of the first two for either API, so staging and previews answer
without photos from both.

## Database access

The host needs `DATABASE_URL_ORDERING`, `DATABASE_URL_MARKETPLACE`, `DATABASE_URL_CHECKOUT` and
`DATABASE_URL_COMMERCIAL_TERMS` to start, besides what every context needs. No route uses the last two
yet. In Ordering its login needs `SELECT` on:

1. `ordering_order_pages`, `ordering_order_line_pages`, `ordering_order_hold_pages`,
   `ordering_account_pages` and `ordering_seller_open_order_claims`.
2. `ordering_payment_deadline_inputs`, `ordering_fulfillment_cancellation_inputs` and
   `ordering_offer_acceptance_inputs`.
3. `ordering_order_refund_timeline_pages`, `ordering_order_refund_totals`,
   `ordering_order_support_money_pages` and `ordering_order_hold_reconciliations`.
4. `ordering_order_review_opportunity_pages`, `ordering_order_review_opportunity_sources` and
   `ordering_order_review_shipment_sources`.
5. `ordering_postage_policy_pages` and `ordering_postage_policy_history`.
6. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_subscription_applications` and
   `event_subscription_checkpoints`.

In Marketplace it needs `SELECT` on `event_store_events`.

## What it refuses and what it keeps

1. A list has 1 to 250 rows, 50 unless asked, and a limit out of range is held within it. The answer
   tells the limit and the offset back as they were given. One that is no whole number is 400
   `invalid_query`.
2. Accepted offers are asked about 1 to 100 at a time, each counted once, and otherwise it is 400
   `validation_failed`. An offer whose order cannot be told for certain is left out.
3. `effectiveAt` is read by the database, and what it cannot read is 500. Without a policy in force
   the answer is the default one.
4. A database that fails and a row that cannot be read are 500. The parity spec pins where these
   statuses are not the TypeScript route's.
5. A read that names the writes it must see waits for the projections in `routes.rs`, which are all
   Ordering's. After an offer was accepted, the lists also wait for the order made of it. The
   TypeScript API waits for the same ones, unless `Chase-Sets-Read-Target-Context` names another
   context: then it waits for that context's.

## Proof

`deployables/platform-api/__tests__/native-ordering-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
