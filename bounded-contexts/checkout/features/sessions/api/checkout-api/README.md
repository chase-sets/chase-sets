# Checkout API

What is in a cart, how it is changed, whether it can be bought and what it costs delivered, how a checkout
begins, is changed, is confirmed and is cancelled, what goes into a Sell List and out of it, how a guest's
becomes that of an account, what a Sell List comes to, and thirteen reads of what an account buys and sells,
under `/api/marketplace`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `checkout`. Both read and
write the same tables, so requests may be split between them. EasyPost is asked about the address a checkout is sent
to. A confirmation has Payments' code start the payment, which asks Stripe.

| Route | Handler |
| --- | --- |
| `GET /account/cart` | `cart.rs` |
| `POST /account/cart/readiness` | `cart.rs`, `readiness.rs` |
| `GET /account/cart/delivered-quote` | `cart.rs`, `delivered_quote.rs` |
| `GET /guest/cart` | `cart.rs` |
| `POST /guest/cart/readiness` | `cart.rs`, `readiness.rs` |
| `POST /account/cart`, `/bulk`, `/commands` | `cart_commands.rs`, `cart_attempt.rs` |
| `POST /account/cart/{lineId}/quantity`, `/fulfillment`, `/remove` | `cart_commands.rs`, `cart_attempt.rs` |
| the same six under `/guest/cart` | `cart_commands.rs`, `cart_attempt.rs` |
| `POST /guest/cart/merge-to-account` | `cart_merge.rs` |
| `GET /account/sell-list` | `sell_list.rs` |
| `GET /account/sell-list/composite-review` | `list_review.rs`, `list_screen.rs` |
| `POST /account/sell-list/readiness` | `list_checkout.rs`, `list_readiness.rs`, `list_plan.rs` |
| `POST /account/sell-list/confirm` | `list_confirm.rs`, `list_claims.rs`, `list_handoff.rs` |
| `GET /account/sell-list/payout-readiness` | `sell_list.rs` |
| `GET /account/sell-list/ship-from-addresses` | `sell_list.rs` |
| `GET /account/sell-list/offer-matches/{offerId}` | `offer_match.rs` |
| `GET /account/sell-list/confirmations/{confirmationId}` | `list_confirmation.rs` |
| `GET /account/checkout-payment-summaries/{paymentId}` | `payments.rs` |
| `GET /account/checkout-sessions/{sessionId}` | `sessions.rs`, `session_state.rs` |
| `POST /account/checkout-sessions` | `session_entry.rs`, `session_start.rs` |
| `POST /account/checkout-sessions/{sessionId}/shipping-option` | `session_change.rs` |
| `POST /account/checkout-sessions/{sessionId}/shipping-address` | `session_address.rs` |
| `POST /account/checkout-sessions/{sessionId}/authenticity-check-opt-in` | `session_change.rs` |
| `POST /account/checkout-sessions/{sessionId}/optimization-goal` | `session_change.rs` |
| `POST /account/checkout-sessions/{sessionId}/fulfillment-preview` | `session_preview.rs` |
| `POST /account/checkout-sessions/{sessionId}/confirm` | `confirm.rs`, `confirm/` |
| `POST /account/checkout-sessions/{sessionId}/cancel` | `session_cancel.rs` |
| `GET /account/checkout-sessions/{sessionId}/payment-confirmation` | `payments.rs` |
| `GET /account/checkout-payment-affordances` | `payments.rs` |
| `GET /account/command-attempts/{attemptId}` | `attempts.rs` |
| `GET /guest/sell-list` | `sell_list.rs` |
| `GET /guest/sell-list/composite-review` | `list_review.rs`, `list_screen.rs` |
| `POST /guest/sell-list/readiness` | `list_checkout.rs`, `list_readiness.rs`, `list_sale.rs` |
| `POST /account/sell-list`, `/commands`, `/{lineId}/remove` | `list_change.rs`, `list_lines.rs` |
| the same three under `/guest/sell-list` | `list_change.rs`, `list_lines.rs` |
| `POST /guest/sell-list/merge-to-account` | `list_merge.rs` |
| `GET /guest/command-attempts/{attemptId}` | `attempts.rs` |
| `GET /support/checkout-references/{supportReference}` | `support.rs` |

The two `POST` of `/cart/readiness` ask with a body and change nothing. The host relays the rest. It relays where a
checkout is sent and its confirmation too if it has no `EASYPOST_API_KEY`, and the confirmation if it has no Stripe
account.

## Who may read what

1. The routes under `/account` need a session. A guest, who has `guest-checkout.manage`, reads its cart,
   what its payment came to, what confirms it and its payment methods, and looks up only the command that
   opened its own Checkout Session. It changes no cart of an account, but for the lines it takes into the
   cart of the account its own session is of. It is not told what a cart costs delivered. It begins, confirms and
   cancels a checkout of its own like anybody else, except one that makes an Offer, which needs an account.
   Before it confirms, it has given a name and an email address, which Auth knows. An agent makes or confirms
   an Offer only with `offers.manage`. To pay takes `orders.manage`, or that a guest pays.
2. Everything is of the session's account. Another account's payment or session is not found. An Offer
   is shown only beside a Listing of the account that can sell what it asks for.
3. The routes under `/guest` are open to everyone. Whose list it is, is what the caller says in
   `X-Checkout-Anonymous-Sell-List-Id`, and for a cart in `X-Checkout-Anonymous-Cart-Id`. Only an id
   that is `anon_` and something after it counts, so no account's list is read there. A list nobody names is empty.
4. A cart without an account is read by whoever knows its name, until an account claims it. Then only that
   account reads it, with its own. An account also reads the one it names in
   `X-Checkout-Anonymous-Cart-Id`, if nobody else has claimed it. Who has, is decided from the cart's own
   events each time: `checkout_cart_claims` only says which to look at. A cart whose events cannot be read
   shows nothing, and a cart of another is answered like one that is empty.
5. A cart is changed by whoever reads it, with three differences. One that an account has claimed is
   changed by that account alone, together with its own: under its own name it takes no more, which is 400.
   An account adds to its own cart only. And 30 requests in ten minutes may add to carts without an account from one address, unless
   the policy of rate limits says otherwise. The address is the first one of `X-Forwarded-For`, or that of
   `CF-Connecting-IP` or `X-Real-IP`. Each process counts for itself.
   A Sell List is changed by the account of the session, which is not a guest's, or under the name the caller
   says. Adding to one without an account has the same limit, counted apart. Taking out has none.
6. What confirms a payment with the provider is told only while the payment can be confirmed.
7. What a Sell List comes to is told to its seller with the terms of the account, and to anybody who names a
   list without an account with the standard terms alone. No offers, stock or photos are told there.
   Whether a list can be confirmed is told to the same people. A seller reads only the reviews and preparations
   that were stored for their own account.
8. Support looks up a reference that a buyer or a seller reads out. That takes the role `platform-admin` and
   `support.manage`. The answer says how far the checkout came, and neither whose it is nor what was paid.

## What an agent is told

`GET /ucp/v1/checkout-sessions/{id}` is made in `agents.rs`, after `support/ucp-support/checkout.ts`. The host has that
route, knows which agent asks and has Ordering's part of the answer
([What agents that shop read](../../../../../../deployables/platform-api/native/README.md#what-agents-that-shop-read)).

1. It takes `orders.view`, or `guest-checkout.manage`, and tells a checkout of the caller's own account only.
2. Whatever is refused or cannot be read is 200 with the code of the refusal, or `validation_failed`, and the same
   words. The reason of a failure goes to the log, as `checkout.agent.read-failed`.
3. While nothing has come of a checkout, Ordering says each time whether its first line can still be bought. Its price
   is that of the quote the checkout has, or else of that answer, or else of the last quote that was recorded. With
   orders, the orders say what it came to. A line nobody has a price of makes the whole `validation_failed`, and a
   checkout nobody has a quote of is `not_found`.
4. While `CHASE_SETS_CHECKOUT_CLOSED` closes, a checkout that would have to be asked of Ordering is `validation_failed`.
5. Photos, refunds and support cases of its orders are not read. The TypeScript reads them on the way, so a checkout
   whose order has photos nobody can read is an error there and is told here.

An agent begins, changes, completes and cancels a checkout at `/ucp/v1/checkout-sessions` and `/ucp/mcp` (`agents/changes.rs`). The host has
settled who asks, that their platform signed it, and that its key was not used
([How agents that shop change a checkout](../../../../../../deployables/platform-api/native/README.md#how-agents-that-shop-change-a-checkout)).

1. All four take `orders.manage`, or `guest-checkout.manage`. While `CHASE_SETS_CHECKOUT_CLOSED` closes, only a cancel goes
   through.
2. A checkout begins with one Listing and a whole number of it, if Discovery still has as many. It is an entry like any
   other (rules below) whose attempt is named after the key, so the same key finds the same checkout, and another
   Listing under it is refused. Its buyer has six hours to go on with it.
3. Lines cannot be changed, and `complete` changes nothing: its buyer pays at the page the answer names.
4. A cancel lets go of the holds and then ends the checkout, as its buyer's own does. A checkout that is over or cancelled
   can still be cancelled.
5. A failure on the way is no refusal. The host is told, because something may have been stored. Two are refusals all the
   same: a hold nobody can say was let go, and a preview that fails. Asking again is safe: the same key finds a
   checkout that was begun, and a cancel goes on from where it stopped.
6. The four are tools of `/ucp/mcp` too. There what a checkout is of is in `checkout` of the arguments, beside `id` alone. A
   checkout that is begun without a key is refused.

An agent also reads and changes a cart at `/mcp`. The four tools and the address of the cart are in `agents/tools.rs`,
after `cart/api/mcp.ts`, and the host has seen who asks, what for and that they are sure
([What agents find](../../../../../../deployables/platform-api/native/README.md#what-agents-find)).

1. Reading takes `orders.view` and changing `orders.manage`. The cart is always the one of the caller's account, with the
   lines of the carts it has claimed.
2. A change is an attempt like any other of the cart (rules 2 to 6 below). Its key is the attempt's, and what is hashed
   are all the arguments but the key and the sentence that confirms them. An attempt with other details, a
   cart that kept changing and a line that is refused are told in words, not by a status.
3. A quantity and where a line is bought from are one attempt of two commands. If one is refused, neither
   is stored and the caller is told why (rule 1 below). The events carry no trace, as in the TypeScript.
4. `dryRun` is refused, as in the TypeScript.

Two more tools there change a checkout, in `agents/session_tools.rs`: `checkout.select-saved-address` and
`checkout.cancel-session`. Both take `orders.manage`. The host keeps their keys and runs a call once under its key.

1. An address is one the account saved, by its `adr_` id. The carrier is asked about it and it is stored as at the route.
   An address the carrier would write another way is refused in words: a tool does not choose between the two.
2. Where the host has no account at the carrier, the TypeScript API answers that tool. While
   `CHASE_SETS_CHECKOUT_CLOSED` closes, it is refused with `checkout_closed`.
3. A cancel lets go of the holds and then ends the checkout, as its buyer's own does, also while checkouts are closed. Of a
   checkout that is cancelled already it tells that. A hold that Inventory does not know, or that may not be gone, is
   refused in the words a buyer is told at the route.
4. Both name the checkout as `chase-sets://checkout/{account}/sessions/{session}`, and the events they stored.

## What a change stores

1. A cart is a stream, `checkout.cart-{owner}`, and each command on a line is one event. A request
   carries one command, or up to 250. Those that are refused store nothing, and the others go on. The quantity
   and the choice of one line are one change: where a part of it is refused, the rest of it is too.
2. Every request but `merge-to-account` names an `attemptId`. What became of it is one event of a stream of
   its own, `checkout.command-attempt-v1-{fingerprint}`, stored in one transaction with the events of the carts.
   Sent again, to either host, it is answered from that event. With other details it is 409.
3. A cart that changed meanwhile is read and decided again, three times in all. After that the attempt is
   stored as refused, and is 409.
4. The product, its words and its picture are the Catalog's. Those of a request are not read. A line
   that is of the same product and is wanted in the same way counts up instead of being there twice.
5. A cart without an account holds 50 lines. A line has at most 2,147,483,647 of its product.
6. A cart whose events cannot be read is not changed, and its sender is told 500. The TypeScript API says 400
   of an account's own cart, and refuses only the command of a claimed one.
7. A guest's cart is taken into that of the account it signed in to, under `merge-to-account`: both are read
   from their events, and what one gains and the other loses is one transaction. A line that is of a
   Listing of the account stays where it is, and one the account has already is only taken out. Where a cart
   changed meanwhile both are read again, four times in all. Whatever goes wrong is 500 `cart_merge_failed`
   and is counted, and the buyer goes on with both carts. Nothing is stored then, unless it was the answer to
   the commit that was lost. To ask again is safe either way: what was taken already is not there any more.
8. A Sell List is a stream too, `checkout.sell-list-{owner}`, and rules 1 to 5 are its own as well, with these
   differences. A request adds one line or takes out up to 250. What is refused is recorded in the attempt, and
   is 400 `checkout_attempt_unresolved` where the request was about one line. So is a list that changed
   meanwhile three times. With other details an attempt is 409 `checkout_attempt_conflict`.
9. A line for an Offer takes the buyer, the quantity and the prices from Checkout's own tables. Whoever names
   a Listing, a quantity, a price or a version must name the ones there are now, or nothing is added. The same
   Offer added again takes its terms as they are now, in the line it has.
10. Taking out a line its list does not have is no failure. A page that still shows it is cleared of it, and
    that is the one row this host deletes.
11. A choice for a checkout is one event of `checkout.session-{sessionId}`, a guest's as well. It is stored even
    where it changes nothing, and what the checkout comes to has to be asked anew. It names no attempt: where
    something else was stored meanwhile it is 400 `concurrency_conflict`, and nobody decides again for the buyer.
    A checkout that was ordered or cancelled takes no choice, and one of an accepted Offer neither another
    shipping option than `standard` nor the authenticity check.
12. A checkout begins with a cart, with one card that is bought at once or with an Offer. It is stored in one
    transaction with what became of its attempt. The key of the attempt is in the body or in one of three
    headers. Only a cart may do without, as the judgement it names says which cart it is. Asked again, to
    either host, it is the same checkout, whatever became of it since. The same key with other details is 409
    `checkout_attempt_conflict`, and opens nothing.
13. A cart is judged again before its checkout begins, and must still be what the buyer was shown. What its
    order would come to is asked of Ordering afterwards, for the first address the buyer has saved. Where that
    fails the checkout stays, and its page asks again. Only of a cart that is too large the buyer hears at once.
    A cart of more than 250 lines, or 50 for a guest, begins no checkout: that is 400 `cart_too_large`, and says
    how many have to wait. An attempt that began one before is still told that one. A card that is bought at
    once is asked about first, and without an answer nothing is stored.
14. `fulfillment-preview` asks Ordering again, for the address and the shipping option the body names or
    those the checkout has, and keeps the answer in one event. A preview the caller sends is never read.
15. A cancelled checkout lets go of what is kept of sellers' stock first, one hold at a time under an attempt
    of its own, and is stored as cancelled after that. Where it is not known whether a hold is gone, it is
    400 and still open, and to cancel again goes on from there. A checkout that is cancelled already is told as
    it is. One that has an order, a payment or an Offer is 409 `checkout_session_not_cancellable`.
16. A guest's Sell List is taken into that of the account it signed in to, under `merge-to-account`. What the
    guest said of how it ships is ended in Fulfillment first, so that nobody else can take the list later. Then
    both lists are read from their events, and what one gains and the other loses is one transaction. A line
    the account has already stays as it is there. One for an Offer takes the quantity the Offer has now. Where
    a list changed meanwhile both are read again, and the fourth time it is 409 `conflict`. A line that the
    account's list does not take is 400, and a list another account has taken is 500. No line moves then. The
    TypeScript API stores each line by itself and does not read again, so it may have moved those before it.
    To ask again is safe either way.
17. What a seller chose for each line of a Sell List is stored as a review, once, in a stream that is named after
    the hash of all it says: `checkout.sell-list-review-v1-{fingerprint}`. It is told again as long as its lines,
    offers and seller are as they were. After that it is 400 `checkout_readiness_stale`.
18. With that review and the id of a confirmation, what the confirmation is made of is stored as well, once, in
    `checkout.sell-list-handoff-v1-{fingerprint}`, while the list stays at the version that was read. The seller
    has to be ready for it: 400 `checkout_seller_not_ready` names the reasons. Asked again it is the same, and with
    other details, or of a list that changed, it is 409 `checkout_confirmation_changed`. The terms and the estimate
    stay as they were then. Whether the photos of a listing are complete is looked at again each time.
19. A seller who saved how they ship before Fulfillment knew their account has shipping turned on when their
    readiness is asked. That is the one thing stored for a list without a review, and Fulfillment stores it.
20. EasyPost is asked about an address before anything else is looked at, and it is stored with what was said of
    it. Where EasyPost would write it another way the buyer chooses first: 409
    `address_standardization_suggested`, with both. One that nothing can be delivered to is 400. Where EasyPost
    fails, says nothing or cannot be understood, the address is taken as it is and is stored as unchecked. Nothing
    is sent out of the states or to a post office box.
21. To confirm a Sell List, Marketplace first takes the steps its seller reviewed, line by line: it accepts each
    offer, and creates and publishes a listing for what no offer takes. Each step is a change of Marketplace's own,
    asked for the seller, with their permissions and counted against their limits, under a name made of the
    confirmation and the line. Then one event, `checkout.sell-list.checkout-confirmed`, says what came of them, at the
    version of the list that was read.
22. The steps and that event are not one transaction. Where a step is not taken the answer is 409
    `checkout_handoff_interrupted` and says how each line stands, and nothing is stored of the list. It says why in
    Marketplace's words where Marketplace refused the step with any, in Checkout's where the seller has to review the
    sale again, and otherwise in one sentence that is always the same. Whoever confirms the same again, at either host,
    meets the steps that were taken under their names, and goes on with the next. The same is so where the host ends
    in between.
23. A confirmation asks for no payment, payout or label. The order of a sold offer and what follows it are made by
    the workers.
24. One confirmation at a time sells from each version of a Sell List. Before its first step a request stores a
    claim in `checkout.sell-list-sale-v1-{fingerprint}`, which is named after the seller and the version, while the
    list is at that version. Another confirmation is 409 `checkout_sell_list_sale_open` then, at either host, until
    the list has changed. A request that has sold and listed nothing takes its own claim back where Marketplace
    refused the step before it wrote anything. After any other answer, or none, the claim stays, and the same
    confirmation goes on with it. From the claim on this host answers by itself, also where it has no room for a
    step: that is 409 `checkout_handoff_interrupted`, and to confirm again goes on.
25. An offer counts as sold only once Marketplace shows that this confirmation accepted it. Where it was accepted in
    another way the line is `conflict`, and where nobody can say it is `ambiguous`.

## What a confirmation does

The steps come in this order, and each is stored before the next one begins, so that a confirmation that is sent
again, to either host, goes on from there and does nothing twice.

1. What cannot be paid for or offered is refused, and nothing is stored. What was ordered or paid with other
   details is 409 `checkout_confirmation_changed`: the checkout keeps two hashes of what its buyer confirmed. A
   checkout that has its payment or its Offer is told as it is.
2. The shipping option, the authenticity check and the address that come with it are chosen as in rules 11 and 16.
   Where the buyer saw another preview than there is now, it is 409 `fulfillment_preview_stale`, unless the
   request says that the change was seen.
3. An Offer goes to Marketplace, under a name that follows from the checkout. If Marketplace has that one already,
   it is taken for this one. That ends it: nothing is held, ordered or paid.
4. Stock is held at Inventory, one hold for all the units of a line, under an attempt that follows from the
   checkout, the line and the hold before it. The holds are stored on the checkout even if one of them failed.
   Several lines are asked for 50 at a time, each under its own attempt, and what Inventory did not get to is asked
   for again. Where nobody knows what became of one, it is asked for once more, and if that is no help its attempt is
   looked up. A single line's attempt is looked up at once.
   Where somebody else has the stock it is 409 `checkout_reservation_unavailable`, with the lines. Holds that were
   made for an earlier quote and that nobody heard of are asked for before the new quote takes its place.
5. Ordering makes the orders from what the preview says and the holds. If an earlier confirmation already has holds,
   Ordering is asked first which orders it made. The orders are stored on the checkout with a plan of what leaves the
   carts: the copies of each line that Ordering says its orders hold. The others stay, and so does everything where
   Ordering does not say. Then each line leaves the buyer's cart, those the buyer has claimed and the one the buyer
   had before signing in, all in one append. The carts are read once for all lines, or for each line where they have
   more than 1,000 together, and anew where they changed meanwhile. If that fails it is 400, and sending it again goes
   on with the carts. A line that lost to other changes of the carts is tried under a new name then, and leaves them
   once.
6. If the orders were there already, Payments is asked first whether it has a payment for this checkout, which an
   earlier confirmation may not have heard of. If it has, that one is stored on the checkout and told as confirmed,
   and no other is started. It may still be unpaid or declined, which its own page tells.
   What it was started with is not known here, so no hash of it is kept.
7. Payments starts the payment of those orders, from the fees and the total the buyer was shown. While Payments does
   not know the orders yet, or their stock is not held yet, it is asked again every half second, for 30 seconds.
   After that it is 409 `payment_start_pending`. A quote that has changed is 409
   `payment_quote_required`.
8. Payments stores its attempt under one key for each checkout before it asks Stripe, and an attempt whose outcome
   nobody knows is never started again. The buyer is then told 409 `payment_start_ambiguous` or
   `payment_creation_in_progress`. If a card was taken and the checkout could not store its payment, the answer is
   `payment_start_ambiguous` too, and the log has `checkout.payment-start-unrecorded` with the id of the checkout.
   Sent again, it finds that payment as in step 6.

What each step stored is in `commitMetadata` of the answer, so that the next page can wait for it.

## Settings

`STRIPE_PUBLISHABLE_KEY`: the key a browser confirms a payment with. Required. It is public. The secret key is read by
[Payments](../../../../../payments/features/payments/api/payments-api/README.md) alone, and the webhook secrets stay
with the TypeScript API.

`CHASE_SETS_CHECKOUT_CLOSED`: whether nobody may check out yet, as the TypeScript API reads it. Required, and
whatever is not `0`, `false`, `no` or `off` closes. Then whatever begins or changes a checkout is 503
`checkout_closed` for whoever is signed in, before their body is read, and the refusal is logged with its route
and the caller's role. A cart is still told, without what it costs delivered.

`TAX_PROVIDER_BACKED_QUOTES_REQUIRED` and `DEPLOYMENT_ENVIRONMENT`: what
[Ordering](../../../../../ordering/features/orders/api/ordering-api/README.md#settings) reads for a preview.
Neither has to be there.

`EASYPOST_API_KEY`, `EASYPOST_MODE` and `EASYPOST_API_BASE_URL`: the account that addresses are checked with, as the
TypeScript API reads them. None has to be there. Without the key the TypeScript API is left to say where a checkout is
sent, and to confirm. The key is in no answer and no log, and neither is an address.

What is left are the settings of the routes a confirmation asks, which `routes.rs` lists: Marketplace's for an Offer,
Payments' for Prepaid Balance, and the rate limits of Auth, Marketplace and Payments. None has to be there. Each counts
as if the buyer had asked that route.

`CHASE_SETS_RATE_LIMITS_DISABLED`, `CHASE_SETS_TRUST_FORWARDED_HEADERS` and what
[Marketplace](../../../../../marketplace/features/listings/api/marketplace-api/README.md#settings) reads to accept an
offer: how many offers an account and an address may accept, and which address a request comes from. None has to be
there. A confirmed Sell List and Marketplace's own route count together.

## Database access

The host needs `DATABASE_URL_CHECKOUT`, `DATABASE_URL_ORDERING`, `DATABASE_URL_COMMERCIAL_TERMS`,
`DATABASE_URL_INVENTORY`, `DATABASE_URL_CATALOG`, `DATABASE_URL_MARKETPLACE`, `DATABASE_URL_IDENTITY`,
`DATABASE_URL_PRICING`, `DATABASE_URL_CHANNELS`, `DATABASE_URL_FULFILLMENT`, `DATABASE_URL_SETTLEMENT`,
`DATABASE_URL_PAYMENTS`, `DATABASE_URL_AUTH` and `PLATFORM_CONTROL_DATABASE_URL` to start, besides what every context needs. Pricing's,
Channels' and the platform's own are only asked by changes, so not where the TypeScript API makes all of them. In
Checkout its login needs `SELECT` on:

1. `checkout_sell_list_line_pages`, `checkout_sell_list_confirmation_pages`,
   `checkout_sell_payout_readiness_pages` and `checkout_ship_from_addresses`.
2. `checkout_sell_offer_pages`, `checkout_marketplace_seller_options`, `checkout_seller_accounts` and
   `checkout_buyer_offer_standing`.
3. `checkout_session_pages`, `checkout_payment_summary_pages` and `checkout_payment_affordance_pages`.
4. `checkout_supply_items`, `checkout_supply_locations` and `checkout_supply_holds`.
5. `checkout_cart_line_pages`, `checkout_cart_claims`, `checkout_catalog_items` and
   `checkout_catalog_item_pictures`.
6. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_subscription_applications` and
   `event_subscription_checkpoints`.

To make changes it needs besides:

1. `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`.
2. `INSERT` on `event_store_events`, and `USAGE` on the sequence `event_store_events_global_position_seq`.
3. `DELETE` on `checkout_sell_list_line_pages`.

Eight things are done by the code of other contexts, over the databases of those contexts and with the access their
READMEs list, even where the environment does not name them:

1. A preview, by [Ordering](../../../../../ordering/features/orders/api/ordering-api/README.md#what-checkout-asks).
2. What paying by card costs, by
   [Payments](../../../../../payments/features/payments/api/payments-api/README.md), from Commercial Terms.
3. The release of a hold, by
   [Inventory](../../../../../inventory/features/inventory-items/api/inventory-api/README.md). It writes to
   Inventory and settles in Marketplace.
4. What a sale to an offer comes to, by
   [Marketplace](../../../../../marketplace/features/listings/api/marketplace-api/README.md#what-checkout-asks),
   from Commercial Terms and Identity. For a confirmed Sell List it also accepts offers and creates and publishes
   listings, with the access to Marketplace, Pricing, Inventory and Ordering that those routes need.
5. A confirmation, by the routes of Inventory, Ordering, Marketplace and Payments that hold stock, make and find
   orders, make an Offer, and find and start a payment. They are asked in this process as the buyer, with the same permissions,
   limits and refusals as over HTTP, and are not relayed.
6. Whether a guest can be reached, by
   [Auth](../../../../../auth/support/runtime-support/auth-api/README.md).
7. What a seller said of how they ship, and the end of what a guest said of it, by
   [Fulfillment](../../../../../fulfillment/features/shipments/api/fulfillment-api/README.md#what-checkout-asks).
   It writes to Fulfillment.
8. Whether anything is held against a seller, by
   [Settlement](../../../../../settlement/features/payouts/api/settlement-api/README.md#what-checkout-asks).

## What it refuses and what it keeps

1. A command is looked up by who sent it, its kind, its target and the id its caller made up. One that
   another request used is `conflict`, one nobody can find is `not-observed`, and one whose outcome
   cannot be read is `ambiguous`. The answer is never stored.
2. A line for a selected Offer has the Offer's quantity, whatever the line was stored with.
3. A read that names the writes it must see waits for the projections in `routes.rs`, which are all
   Checkout's. A cart and a Sell List wait for those they are made of alone. The TypeScript API waits for the same
   ones, unless `Chase-Sets-Read-Target-Context` names another context: then it waits for that
   context's.
4. Where writes apply the cart inside the request (`PROJECTION_INLINE_APPLY_ENABLED`), a cart event counts
   as seen once it is applied, before the checkpoint has passed it. This host looks at the same record of
   it whatever that setting is, as the TypeScript API does.
5. What a cart comes to is judged anew from its lines and the Listings of the moment. The ids of a
   judgement are hashes of all it was made from, so both hosts give the same cart the same ones, and a
   checkout can tell that something has changed.
6. What was judged is counted in `chase_sets_checkout_observability_events_total`, as the TypeScript API
   does, without saying whose cart it was.
7. A time that is stored as `infinity` is 500. The TypeScript routes tell an empty text or none. Nothing
   writes one.
8. A Checkout Session is told from its page. While nothing has come of it, it is read from its events as
   well, and they are told where they know of an order, a payment, an Offer or a cancellation that the page
   does not. A session that is ordered and not paid is told with the quote its orders were made from. A cart
   that is ordered, paid or not, is told with the lines its orders do not hold in full, which stayed in the cart
   (`cart_line_ids_left_out`). It is left out where there are none, or where nobody noted what was ordered.
9. The cart of a session that nobody has ordered is judged again on every read, with what its buyer decided
   before. If it is not the same any more, the answer is 400: `readiness_snapshot_stale`,
   `split_group_handoff_stale` or `unresolved_fulfillment`. A cart its buyer had before signing in is part of
   that, unless another account has claimed it since. That of a cancelled session is judged as well.
10. Where an account is shown a guest's cart beside its own, a line whose only selected option lacks a name
    is 500. The TypeScript route answers it without that name. Nothing writes one.
11. A stored claim without an account, or with a snapshot that is `false`, `0` or an empty text, still closes
    its cart here. Nothing writes one.
12. A change is not applied to the cart's page inside the request, which the TypeScript API does where
    `PROJECTION_INLINE_APPLY_ENABLED` is `true`. That is the best effort of
    [ADR 0025](../../../../../../docs/adr/0025-write-path-inline-projection-apply.md): the worker applies
    every change on both paths, and a read that names a change waits for it. So with the setting on, a cart
    can show a native change later: the next read of the cart waits for the worker. An environment that has the
    setting on and answers Checkout's changes natively, as staging does, should have the time from an addition
    to the cart that shows it measured. Where that is too long, `checkout:writes` goes back to its exceptions.
13. A Sell List whose events cannot be read is not changed, and its sender is told 500. The TypeScript routes
    say 400 of it, and name what they could not read.
14. What a seller confirmed is told from the events of the list. It is 500 unless its event is what the list
    allowed at that point, and has the hash it was stored with, if it has one. The TypeScript route says 400
    of it.
15. A checkout with an event nobody knows is 500 where it is shown. The TypeScript route says 400 of it. A choice
    for a checkout whose events cannot be read, or that the database does not take, is 500 on both.
16. A request with a body that finds no room for its rows and has stored nothing is left to the TypeScript API,
    as the host's README says. It may then be counted by both. One that finds no connection is told to come
    again only where its handler fails with that: taking over a guest's cart is 500 `cart_merge_failed` then, and
    a cart that could not be looked up may be told as closed.
17. Whatever begins or changes a checkout is 400 or 409 only for a refusal: one of Checkout's own, or one that
    another context answered with 400 to 499 other than 408, or with one of the codes in `src/others.rs`. A refusal
    without words has words of its own here. All else is 500, says nothing of the cause and is logged, on both. A
    value in a request that JavaScript cannot read is such a failure too. Where a hold may or may not be gone, both
    say 400, and the log says why.
18. What a cart costs delivered is asked for 3 seconds. After that the cart is told with `quote-timeout`. No
    refusal of Ordering or Payments fails the read: the answer says what is missing.
19. Where the terms of an offer cannot be read, its line says "Offer terms are unavailable.", and the log says why.
    The TypeScript route tells the seller the error itself. An offer that a product could be sold to is left out
    then, on both. An offer whose stored version is no version is 500. The TypeScript answers 400.
20. Where a stored line of a Sell List or one of its events makes no sense, whether the list can be confirmed is 500,
    because its seller cannot mend that. The TypeScript route tells some of these as 400. A stored review or
    preparation that makes no sense is refused alike, and a database that does not answer is 500 on both. What
    cannot be read of another context, of payouts or of terms is no failure on either: the seller is not ready then,
    or the sale has no estimate, and the log says why.
21. An address that is too long for an event is 400 `payload_too_large` here, and a card bought at once or an Offer
    that is started with too much text is 400 `cart_too_large`. The TypeScript routes say 500.
22. This host waits 15 seconds for EasyPost to say something of an address, and then takes it as unchecked.
23. A Sell List that is changed while Marketplace takes its steps is 409 `conflict`, in words of its own here. The
    TypeScript route says 400 where the change took a line out that was sold. What Marketplace did stays done on
    both.
24. Who confirms a Sell List is looked up once, as for any request here. The TypeScript asks Marketplace over HTTP,
    where they are looked up for each step, so a session that ends meanwhile stops the steps that are left there.
25. A confirmation has the 60 seconds of a slow route. After that its buyer is told 503, while the confirmation goes
    on to its end. Sent again it is told what became of it, or that the payment is in progress. A host that is told to stop
    gives it 30 seconds, and sent again it goes on from there.
26. What the payment has to be read after is taken from the header `Chase-Sets-Read-After-Write`. The TypeScript
    route also reads it from the query of the request.
27. Who confirms is looked up once, with what they may do. The TypeScript route looks it up again for each of the
    routes it asks, so there a session that ends meanwhile ends the confirmation too.
28. A confirmation is left to the TypeScript API, as rule 16 has it, only until something is stored or Ordering or
    Stripe is asked to change something: a choice it was sent with, a hold that is let go, its preview, its
    orders, or the end of an earlier declined payment. After that this host alone answers it. Where it finds no
    room it is 500, or 409 once its payment was begun, and it can be sent again. EasyPost may have been asked
    whether an address exists by then, and the TypeScript API asks that again.
29. A confirmation takes room for all of its steps before the first, six times what its session takes. For 250 cards, the
    most an order has, that was 31 MiB from one seller, 34 from 25 and 62 from 250. What passes the 32 MiB a write may
    hold is left to the TypeScript API whole, and so is a repeat of it.

## Proof

`native-checkout-parity.test.ts` and, for what changes a cart, a Sell List or a checkout,
`native-checkout-cart-parity.test.ts`, `native-checkout-sell-list-parity.test.ts`,
`native-checkout-session-parity.test.ts`, `native-checkout-address-parity.test.ts` and
`native-checkout-entry-parity.test.ts`, and for what a Sell List
comes to and how a guest's is taken over `native-checkout-review-parity.test.ts` and
`native-checkout-list-merge-parity.test.ts`, and for whether it can be confirmed
`native-checkout-list-readiness-parity.test.ts`, and for what is sold then
`native-checkout-list-confirm-parity.test.ts`, in
`deployables/platform-api/__tests__` send the same requests to the TypeScript API and to this host in
front of a second one, on two copies of the same databases. They compare the status, headers and body of
each answer, and what is stored. They are run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own. `native-agent-checkouts-parity.test.ts` and `native-agent-carts-parity.test.ts` do the
same for what an agent is told and changes.
