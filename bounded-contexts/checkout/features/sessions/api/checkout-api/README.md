# Checkout API

Ten reads of what an account buys and sells, under `/api/marketplace`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `checkout`. Both read the same
tables, so requests may be split between them. Nothing here writes or asks the payment provider.

| Route | Handler |
| --- | --- |
| `GET /account/sell-list` | `sell_list.rs` |
| `GET /account/sell-list/payout-readiness` | `sell_list.rs` |
| `GET /account/sell-list/ship-from-addresses` | `sell_list.rs` |
| `GET /account/sell-list/offer-matches/{offerId}` | `offer_match.rs` |
| `GET /account/checkout-payment-summaries/{paymentId}` | `payments.rs` |
| `GET /account/checkout-sessions/{sessionId}/payment-confirmation` | `payments.rs` |
| `GET /account/checkout-payment-affordances` | `payments.rs` |
| `GET /account/command-attempts/{attemptId}` | `attempts.rs` |
| `GET /guest/sell-list` | `sell_list.rs` |
| `GET /guest/command-attempts/{attemptId}` | `attempts.rs` |

The host relays the rest: every write, the carts, a Checkout Session itself, the review of a Sell List
with its terms, its confirmations, and the lookup for support.

## Who may read what

1. The routes under `/account` need a session. A guest, who has `guest-checkout.manage`, reads what
   its payment came to, what confirms it and its payment methods, and looks up only the command that
   opened its own Checkout Session.
2. Everything is of the session's account. Another account's payment or session is not found. An Offer
   is shown only beside a Listing of the account that can sell what it asks for.
3. The routes under `/guest` are open to everyone. Whose list it is, is what the caller says in
   `X-Checkout-Anonymous-Sell-List-Id`, and for a cart in `X-Checkout-Anonymous-Cart-Id`. Only an id
   that begins with `anon_` counts, so no account's list is read there. A list nobody names is empty.
4. What confirms a payment with the provider is told only while the payment can be confirmed.

## Settings

`STRIPE_PUBLISHABLE_KEY`: the key a browser confirms a payment with. Required. It is public. The secret
key and the webhook secrets stay with the TypeScript API.

## Database access

The host reads `DATABASE_URL_CHECKOUT`, besides what every context needs. Its login needs `SELECT` on:

1. `checkout_sell_list_line_pages`, `checkout_sell_list_confirmation_pages`,
   `checkout_sell_payout_readiness_pages` and `checkout_ship_from_addresses`.
2. `checkout_sell_offer_pages`, `checkout_marketplace_seller_options`, `checkout_seller_accounts` and
   `checkout_buyer_offer_standing`.
3. `checkout_session_pages`, `checkout_payment_summary_pages` and `checkout_payment_affordance_pages`.
4. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_subscription_applications` and
   `event_subscription_checkpoints`.

## What it refuses and what it keeps

1. A command is looked up by who sent it, its kind, its target and the id its caller made up. One that
   another request used is `conflict`, one nobody can find is `not-observed`, and one whose outcome
   cannot be read is `ambiguous`. The answer is never stored.
2. A line for a selected Offer has the Offer's quantity, whatever the line was stored with.
3. A read that names the writes it must see waits for the projections in `routes.rs`, which are all
   Checkout's. A Sell List waits for those it is made of alone. The TypeScript API waits for the same
   ones, unless `Chase-Sets-Read-Target-Context` names another context: then it waits for that
   context's.
4. Where writes apply the cart inside the request (`PROJECTION_INLINE_APPLY_ENABLED`), the TypeScript
   API takes a cart event as seen once it is applied, before the checkpoint has passed it. This host
   waits for the checkpoint, so it may wait longer and never answers from less.
5. A time that is stored as `infinity` is 500. The TypeScript routes tell an empty text or none. Nothing
   writes one.

## Proof

`deployables/platform-api/__tests__/native-checkout-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
