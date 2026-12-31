# Ordering API

Ten reads of an account's purchases and sales, and of the postage policies operators keep. Beside them the
cancellation of an order by either side, and what operators change of the policies. They are under
`/api/marketplace`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `ordering`. Both read the same
tables and write the same events, so requests may be split between them. `PLATFORM_API_NATIVE_EXCEPT`
hands single routes back, such as `POST /api/marketplace/account/purchases/{id}/cancel`. Nothing here
asks another service.

| Route | Handler |
| --- | --- |
| `GET /account/purchases` | `orders.rs` |
| `GET /account/purchases/accepted-offers` | `orders.rs` |
| `GET /account/purchases/checkout/orders` | `checkout.rs` |
| `GET /account/purchases/{id}` | `orders.rs` |
| `GET /account/sales` | `orders.rs` |
| `GET /account/sales/order-capacity` | `orders.rs` |
| `GET /account/sales/{id}` | `orders.rs` |
| `GET /admin/postage-policies` | `postage.rs` |
| `GET /admin/postage-policies/active` | `postage.rs` |
| `GET /admin/postage-policies/{id}` | `postage.rs` |
| `POST /account/purchases/{id}/cancel` | `cancel.rs` |
| `POST /account/sales/{id}/cancel` | `cancel.rs` |
| `POST /admin/postage-policies/preview` | `postage_changes.rs` |
| `POST /admin/postage-policies` | `postage_changes.rs` |
| `PUT /admin/postage-policies/{id}` | `postage_changes.rs` |
| `POST /admin/postage-policies/{id}/activate` | `postage_changes.rs` |
| `POST /admin/postage-policies/{id}/clone` | `postage_changes.rs` |
| `POST /admin/postage-policies/{id}/retire` | `postage_changes.rs` |

Three of Ordering's routes are not here: `POST /account/purchases/checkout`, its `preview` and
`POST /account/purchases/{id}/cleanup-authority`. The host relays them and every other request under
`/api/marketplace`. A test reads the TypeScript routes and fails when another one is missing.
Fulfillment's `/account/sales/shipments` and
`/account/sales/channel-shipping-preferences` are relayed by name, because `/account/sales/{id}`
would take them. Where Fulfillment is enabled and has the route, it answers.

## Who may do what

1. The reads of purchases and sales need `orders.view` and tell only what the session's account bought or
   sold. Another account's order is not found. A guest reads a purchase with `guest-checkout.manage`.
2. A buyer is not told what the seller earns, which terms applied, where the parcel starts from, or
   whether a support case holds the seller's money.
3. An order says whether its reader may review the other side. That needs `reputation.view` and
   `reputation.manage`, and is `unavailable` without them, when it cannot be read, and while the
   projection behind it is not active, is blocked or is behind Marketplace on this order. The order is answered all the same.
4. Postage policies need `postage-policies.view`, and a change or a preview `postage-policies.manage`.
5. A cancellation needs `orders.manage`, and is of what the session's account bought or sold.
6. Which orders a checkout made is told to anyone who is signed in, a guest too, for the account's own
   checkouts. Another account's checkout has none.

## How an order is cancelled

1. The order's page says whether it can be: while it waits for stock or payment, and once it is paid for as
   long as its shipment waits for its package. A buyer waits until a payment that was begun has ended.
2. In one transaction the buyer's purchase limits get back what the order took of them, and the order gains
   `ordering.order.cancelled`. The append is last, so the event store's lock is held for the commit alone.
3. An order that has been cancelled, and whose page does not say so yet, is told as cancelled and gains
   nothing. Once the page says so, it is refused.
4. When another writer was first, nothing is kept and the caller is told to try again, as in the TypeScript.

## How a postage policy is changed

1. A policy is made as a draft with an id of its own, and changed whole. A number that the body leaves out is
   zero and a list is empty. A value that needs a signature or insurance is the usual one when it is left out,
   and none when it is null.
2. An activation and the retirement of every policy in force are one append, all of it or nothing. What is in
   force is read from the policies' own events, as the table may not show the last activation yet. Every other
   policy that is not retired has to be at the version that was read. When one is not, all is read again, five
   times at most, so of two activations at once the later one stays.
3. A copy is a new draft with what the policy's page says.
4. There is no key to send with a change. A policy that is made twice is there twice.
5. A preview stores nothing. It takes any number, as a plan does, and does not say what is wrong with a policy.
6. A body that is not JSON is 500 where a policy is made, changed or tried, and an empty one elsewhere. What a
   cancellation is sent is not read.
7. Every refusal is 400 `validation_failed` with its reason.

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
yet. For the reads its login needs `SELECT` in Ordering on:

1. `ordering_order_pages`, `ordering_order_line_pages`, `ordering_order_hold_pages`,
   `ordering_account_pages` and `ordering_seller_open_order_claims`.
2. `ordering_payment_deadline_inputs`, `ordering_fulfillment_cancellation_inputs` and
   `ordering_offer_acceptance_inputs`.
3. `ordering_order_refund_timeline_pages`, `ordering_order_refund_totals`,
   `ordering_order_support_money_pages`, `ordering_order_hold_reconciliations` and
   `ordering_order_payment_disputes`.
4. `ordering_order_review_opportunity_pages`, `ordering_order_review_opportunity_sources` and
   `ordering_order_review_shipment_sources`.
5. `ordering_postage_policy_pages` and `ordering_postage_policy_history`.
6. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_subscription_applications` and
   `event_subscription_checkpoints`.

7. `ordering_order_source_claims`.

For the changes it needs besides:

1. `SELECT` and `INSERT` on `event_store_events`, and `SELECT`, `INSERT` and `UPDATE` on
   `event_store_streams`.
2. `USAGE` on the sequence `event_store_events_global_position_seq`.
3. `SELECT` and `UPDATE` on `ordering_listing_purchase_limit_claims` and
   `ordering_listing_purchase_limit_usage`.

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
6. Which orders a checkout made is asked of the events themselves and still waits for all of Ordering's
   projections, as in the TypeScript. A checkout that has not said it is done tells its orders once all of them
   are there.

Of a change:

1. A time is a day, or a day with a time and a zone, as in `2026-07-01` or `2026-07-01T14:00:00Z`; without a
   zone it is in UTC. The TypeScript also takes what only JavaScript reads.
2. A connection or a commit that was lost is 500, and so is an event, an address or a payload in the database
   that nobody writes. The TypeScript answers 400.
3. A body with a number that no double holds, such as `1e999`, is no JSON here.
4. A history of more than 10,000 events is 500.

## Proof

`deployables/platform-api/__tests__/native-ordering-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases, and
`native-ordering-writes-parity.test.ts` beside it does so for the changes and compares all they store. Each
compares the status, headers and body of each answer. They are run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
each on a cluster of its own.
