# Ordering API

Ten reads of an account's purchases and sales, and of the postage policies operators keep. Beside them what
a checkout would order, the orders it becomes, the cancellation of an order by either side, what became of
the stock of a cancelled one, and what operators change of the policies. They are under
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
| `POST /account/purchases/checkout/preview` | `checkout/preview.rs` |
| `POST /account/purchases/checkout` | `checkout/confirm.rs` |
| `POST /account/purchases/{id}/cancel` | `cancel.rs` |
| `POST /account/purchases/{id}/cleanup-authority` | `cleanup.rs` |
| `POST /account/sales/{id}/cancel` | `cancel.rs` |
| `POST /admin/postage-policies/preview` | `postage_changes.rs` |
| `POST /admin/postage-policies` | `postage_changes.rs` |
| `PUT /admin/postage-policies/{id}` | `postage_changes.rs` |
| `POST /admin/postage-policies/{id}/activate` | `postage_changes.rs` |
| `POST /admin/postage-policies/{id}/clone` | `postage_changes.rs` |
| `POST /admin/postage-policies/{id}/retire` | `postage_changes.rs` |

All of Ordering's routes are here. The host relays every other request under `/api/marketplace`. A test reads
the TypeScript routes and fails when one is missing. Nothing opens evidence windows any more, so a confirm that
names one, in `x-evidence-window-id` or `x-evidence-window-sub-invocation`, is refused with 409
`evidence-window-source-failed`, also where the header is empty. Fulfillment's `/account/sales/shipments` and
`/account/sales/channel-shipping-preferences` are relayed by name, because `/account/sales/{id}`
would take them. Where Fulfillment is enabled and has the route, it answers.

What an agent that shops reads of one order, `GET /ucp/v1/orders/{id}`, is made in `agents.rs`. The host has that
route and knows which agent asks
([What agents that shop read](../../../../../../deployables/platform-api/native/README.md#what-agents-that-shop-read)).
The same file gives Checkout's answer to an agent the orders of a checkout and what it would come to now. The latter is
the preview that `/account/purchases/checkout/preview` answers with.

## What agents read

At `/mcp`, `agent_reads.rs` answers these tools and one address with what the read of a route finds. The
[host](../../../../../../deployables/platform-api/native/README.md#what-agents-find) decides who may call them, and
answers one only while each route it tells of is native.

| Tool or address                                      | Route under `/api/marketplace`                                    |
| ---------------------------------------------------- | ----------------------------------------------------------------- |
| `ordering.list-orders`                               | `/account/purchases`, or `/account/sales` for `side` `sale`       |
| `ordering.get-order`                                 | `/account/purchases/{id}`, or else `/account/sales/{id}`          |
| `chase-sets://ordering/{accountId}/orders/{orderId}` | the same                                                          |
| `ordering.list-postage-policies`                     | `/admin/postage-policies`                                         |
| `ordering.get-postage-policy`                        | `/admin/postage-policies/{id}`, for an id that starts with `opp_` |
| `ordering.preview-postage-policy`                    | `POST /admin/postage-policies/preview`                            |

An order is told without `reviewOutcome`, and says on which `side` of it the account is. The preview takes the spaces
around a text away, and refuses a blank name of an option or a flag. It stores nothing.

## What agents change

`agent_changes.rs` answers these tools for operators at `/mcp`. Each ends in the change of the route beside it. The
host looks at who asks, at what they agreed to and at the key, and answers a tool only while its route is native.

| Tool                               | Route under `/api/marketplace/admin/postage-policies` |
| ---------------------------------- | ----------------------------------------------------- |
| `ordering.create-postage-policy`   | `POST /`                                              |
| `ordering.revise-postage-policy`   | `PUT /{id}`                                           |
| `ordering.activate-postage-policy` | `POST /{id}/activate`                                 |
| `ordering.retire-postage-policy`   | `POST /{id}/retire`                                   |
| `ordering.clone-postage-policy`    | `POST /{id}/clone`                                    |

1. An id starts with `opp_`. An activation and the end of a policy need a reason.
2. The spaces around a label, a version and the names in a list are taken away, and a blank name in a list is refused.
3. A change that another one came before is refused. The same call under a new key is made with what is there then.
4. What cannot be stored, because it is too large or has the character NUL, is a failure.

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
   checkouts. Another account's checkout has none. The same callers may try and confirm a checkout. A guest is
   refused a listing that limits what an account buys in a day or in all.
7. Only the account a checkout was started for in Checkout can confirm it. One that Checkout does not know is
   the first buyer's who does.
8. An agent is told an order with `orders.view`: as a purchase where its account bought it, and otherwise as a
   sale. What the sale earns and which stock it came from is told of a sale only. A guest is told nothing there. The
   photos, the refunds and the support cases of an order are not in that answer. The TypeScript reads them all the
   same, so an order whose photos nobody can read is an error there and is told here.

## What a checkout becomes

1. A preview reads what the lines can be bought from, the buyer's use of purchase limits, the checkout's own
   holds from Checkout's events, the postage policy and rates in force, and what an authenticity check costs.
   It sorts out the lines that cannot be sold and finds a plan for the others. It stores nothing.
   When what a line can be bought from cannot be read, only the lines that need it are left out. They say
   that they could not be checked, and the log says why. The first connection that is lost is replaced, and the
   same is read again. Without another, or when that one is lost too, the whole preview fails, where the
   TypeScript leaves out the line.
2. `checkout/search.rs` looks for the plan. Up to 10,000 allocations are priced in every way, and the best one
   wins. Past that it starts from the cheapest copies and from each of 12 sellers, and changes one product at
   a time while that helps. Ways to meet one product are looked for in up to 20,000 steps. When those end
   without one, the product counts as sold out. What is counted is the same in both runtimes, and nothing is
   timed, so a preview and its confirm choose the same plan wherever they are answered.
3. A confirm works out the same again. A buyer who has seen another revision is told to look again, unless
   they acknowledged the change, and one who saw another fee for the check is answered 409 with the new one.
4. It then claims in steps, each a transaction of its own: the checkout, the purchase limits of each listing,
   the units of every listing, and a place at each seller who limits their open orders. A listing that offers
   fewer units than the orders take, beside what others claimed, refuses the whole checkout. One that follows
   its stock is not counted, and none is until all listings have been read in. A seller without a place loses
   their orders, and the others are made. Last, the orders are stored with the claim that names them, all or
   none, and what was taken for the sellers left out is given back: of the buyer's purchase limits, and the
   units. The claim also says which lines of the checkout the orders hold, and how many copies of each
   (`checkout/ordered.rs`). That can be fewer than were asked: a line that takes any listing may be split over
   sellers, and one of them may have no place.
5. When a step fails, a confirm gives back what it claimed. It runs to its end when the caller leaves.
   An order too large for one event is 400 `cart_too_large`: nothing is stored, and the claims are given back.
   Where giving back fails, the answer is 500 whatever stopped the confirm. The log says why, and whether a refusal
   or which failure came before. The claims stay, and a later confirm of the checkout gives them back.
6. A confirm that is repeated is told the orders there are, whatever else its body says, and the lines they hold
   as the claim has them. Whoever asks which orders a checkout made is told the same. Where nobody noted the
   lines, `orderedLines` is left out. An empty list means that the orders hold none. While another confirm
   works it is refused. One whose process died is undone by the next confirm, 60 seconds after its last sign of
   life: the claim is made recent again once the purchase limits are taken, and at each seller.
7. What a checkout of nothing or of one's own cards is refused for is found before anything is claimed. The
   TypeScript finds some of it after, and then gives back its claims, so both leave the same.

## What a confirm leaves that stopped

`src/interrupted.rs` is the worker's job `ordering.interrupted-order-release`, which the worker's native host runs every
minute where it is listed. A confirm whose process stopped has claimed places of sellers, purchase limits and units of
listings, and made no orders. The buyer's next confirm gives those back first. The job does the same for a buyer who
does not come back, by the same code, once the claim is half an hour old. Each seller's place, limit and unit goes back
behind the lock of the claim, so a confirm that was only slow writes nothing more, and a second worker finds nothing.

It works through 100 claims a pass and begins none after 20 seconds, and the next pass goes on after the last of them.
Where a confirm holds a claim's lock it waits, until the pass ends after a minute. A claim that cannot be given back is
named with `not-stored`, `overtaken` or `claim-unreadable`, and the others get their turn. Three things differ from the
TypeScript's job: it says which claims failed and not only how many, it begins no claim after 20 seconds, and it has one
connection to Ordering besides the one its lease is checked on.

`../interrupted-order-native-runner-parity.db.test.ts` runs both over copies of the same claims.

## What Checkout asks

A checkout session keeps the preview of what it would order. The TypeScript API asks for it over HTTP, at
`POST /account/purchases/checkout/preview`. Checkout's native routes call `for_checkout.rs` instead, which is
the work of that route with the same answers and refusals, over Ordering's own database access. It is part of
Checkout's routes: they work it out here even where the environment does not name `ordering`, or hands that
route back to TypeScript.

## How an order is cancelled

1. The order's page says whether it can be: while it waits for stock or payment, and once it is paid for as
   long as its shipment waits for its package. A buyer waits until a payment that was begun has ended.
2. In one transaction the buyer's purchase limits get back what the order took of them, and the order gains
   `ordering.order.cancelled`. The append is last, so the event store's lock is held for the commit alone.
3. An order that has been cancelled, and whose page does not say so yet, is told as cancelled and gains
   nothing. Once the page says so, it is refused.
4. When another writer was first, nothing is kept and the caller is told to try again, as in the TypeScript.

## What became of the stock of an order

`POST /account/purchases/{id}/cleanup-authority` tells a buyer with `orders.view` whether the stock of a
purchase was given back. It changes nothing.

1. The body is `windowOpenedAt` alone, a time in UTC such as `2026-08-01T00:00:00Z`. Anything else is 400. An
   order that was made before that time is 409.
2. The answer comes from whole histories: the order's in Ordering, and in Inventory that of each reservation and
   each hold. No projection is read, so nothing is waited for.
3. An order that is not there, or is another buyer's, is 404. Whatever cannot be read, is not as it must be, or
   says otherwise on one side than on the other is 409 `ordering_cleanup_authority_incomplete`, a database that
   does not answer too: none of it is permission to take the stock for given back.
4. `state` is one of these. The first two never look at Inventory.
   a. `live-cancelable`: the order was neither paid nor cancelled.
   b. `captured-remedy-required`: it was paid, whether it was cancelled since or not.
   c. `cancelled-release-pending`: it was cancelled, and Inventory still holds some of its stock.
   d. `cancelled-cleanup-blocked`: a hold was used, ran out, or was given back for another reason or before the
      cancellation.
   e. `cleanup-complete`: every hold was given back for the cancellation, or there never was one.
5. An order may have up to 500 events and 64 requests for stock, and a hold up to 64 events.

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

4. `TAX_PROVIDER_BACKED_QUOTES_REQUIRED` with `DEPLOYMENT_ENVIRONMENT`: whether production needs a provider to
   quote tax. There is none, so a checkout is then refused. An environment without a name counts as production.
5. `CHASE_SETS_CHECKOUT_CLOSED`: whether nobody may check out yet, as the TypeScript API reads it. Required, and
   whatever is not `0`, `false`, `no` or `off` closes. Then a preview and a confirm are 503 `checkout_closed` for
   whoever is signed in, before their body is read, and the refusal is logged with its route and the caller's
   role. What Checkout asks is refused as well.

## Database access

The host needs `DATABASE_URL_ORDERING`, `DATABASE_URL_MARKETPLACE`, `DATABASE_URL_CHECKOUT`,
`DATABASE_URL_COMMERCIAL_TERMS` and `DATABASE_URL_INVENTORY` to start, besides what every context needs. For the reads its login needs
`SELECT` in Ordering on:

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
3. `SELECT` on `ordering_market_listing_inputs`, `ordering_inventory_item_inputs`,
   `ordering_inventory_hold_inputs`, `ordering_catalog_card_variants`, `ordering_offer_order_admissions`,
   `ordering_listing_quantity_start` and `platform_policy_documents`.
4. `SELECT`, `INSERT`, `UPDATE` and `DELETE` on `ordering_order_source_claims`,
   `ordering_seller_open_order_claims`, `ordering_listing_purchase_limit_claims` and
   `ordering_listing_quantity_claims`.
5. `SELECT`, `INSERT` and `UPDATE` on `ordering_listing_purchase_limit_usage` and
   `ordering_seller_order_capacity_inputs`.
6. `SELECT` and `UPDATE` on `ordering_listing_quantities`, whose rows it locks.

In Marketplace, Checkout, Inventory, Fulfillment, Catalog, Payments and Settlement it needs `SELECT` on
`event_store_events`, and in Commercial Terms on `platform_policy_documents`. Of the last four of the seven only
the waits read, to tell which events of a change Ordering handles, and for them it needs `USAGE` on
`event_store_events_global_position_seq` in each.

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
   that nobody writes. For a postage policy the TypeScript answers 400.
3. A body with a number that no double holds, such as `1e999`, is no JSON here.
4. A history of more than 10,000 events is 500.
5. A cancellation is 400 only for what the order or its page says against it. When another change of the order was
   stored first it is 409 `conflict`, and nothing of it is kept. Anything else is 500, says nothing of the cause
   and is logged, on both.

Of a checkout:

1. A body that is no JSON object is 400, as in the TypeScript, and so is one of more than 250 lines.
2. A quantity that is no positive whole number is 400 before anything is read.
3. A checkout that would make no order is refused before anything is claimed. The TypeScript claims first and
   gives that back, which leaves a row of order capacity for a seller without a limit.
4. Shipping rates are read for each request. The TypeScript uses them for a second.
5. A preview, a confirm and the question which orders there are answer 400 only for a refusal of Ordering's own. A
   body with a line that is null, or an id or a number that cannot be read, is one of them. Anything else is 500, on
   both: a failed database, an amount beyond what money can be, a policy or a claim that cannot be read, tax that no
   provider can quote, or events that changed meanwhile. The log says why.
6. A listing whose seller has no complete address to ship from counts as one without stock, on both: another one
   serves the line, or the line is left out. One whose fees are more than its seller gets for it is refused with
   words for the buyer.

## Proof

`deployables/platform-api/__tests__/native-ordering-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases, and
`native-ordering-writes-parity.test.ts` and `native-ordering-checkout-parity.test.ts` beside it do so for the
changes and for checkouts, and compare all they store. `native-agent-ordering-changes-parity.test.ts`
does so for what agents change, and `native-agent-ordering-parity.test.ts` for what they
read, and compares what is kept of each call. Each
compares the status, headers and body of each answer. They are run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
each on a cluster of its own.
