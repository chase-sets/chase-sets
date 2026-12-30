# Payments API

Eleven reads of what an account pays, under `/api/marketplace/account`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `payments`. Both read the same
tables, so requests may be split between them. Nothing here writes or asks the payment provider.

| Route | Handler |
| --- | --- |
| `GET /account/order-inputs` | `orders.rs` |
| `GET /account/checkout/status` | `checkout.rs` |
| `GET /account/checkout/preview-status` | `checkout.rs` |
| `GET /account/checkout/recovery` | `checkout.rs` |
| `GET /account/checkout/saved-instruments` | `methods.rs` |
| `GET /account/checkout/payment-start/{sessionId}` | `payments.rs` |
| `GET /account/marketplace-checkout-fee-policy` | `fees.rs` |
| `GET /account/payment-methods` | `methods.rs` |
| `GET /account/payments/{id}` | `payments.rs` |
| `GET /account/payments/{id}/timeline` | `payments.rs` |
| `GET /account/wallet-fundings` | `funding.rs` |

The host relays the rest: every write, a payment read with `readProcessorStatus=1`, which asks the
provider, and `wallet-fundings/availability` and `wallet-fundings/{fundingId}`.

## Who may read what

1. Payment methods and wallet fundings need `orders.view`. A guest reads the other nine with
   `guest-checkout.manage`.
2. Everything is of the session's account, except the fee policy, which is the same for everyone.
   Another account's payment is not found.
3. What confirms a payment with the provider is told only while the payment can be confirmed.
4. The provider's references for a saved method are never told. Checkout is offered only the methods it
   can use, without what the page that manages them shows besides.

## Settings

1. `STRIPE_PUBLISHABLE_KEY`: the key a browser confirms a payment with. Required. It is public. The
   secret key and the webhook secrets stay with the TypeScript API.
2. `MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL`, `MARKETPLACE_LISTING_PHOTO_STORAGE_KIND`,
   `CATALOG_ASSET_PUBLIC_BASE_URL`, `CHASE_SETS_RUNTIME_PROFILE` and `DEPLOYMENT_ENVIRONMENT`: as for
   [Ordering](../../../../../ordering/features/orders/api/ordering-api/README.md#settings).

## Database access

The host reads `DATABASE_URL_PAYMENTS`, `DATABASE_URL_COMMERCIAL_TERMS` and
`DATABASE_URL_SETTLEMENT`, besides what every context needs. In Payments its login needs `SELECT` on:

1. `payments_payment_pages`, `payments_payment_creation_reservations`, `payments_provider_operations`,
   `payments_provider_idempotency_keys` and `payments_provider_webhook_events`.
2. `payments_order_inputs`, `payments_saved_checkout_instruments` and `payments_wallet_funding_pages`.
3. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_subscription_applications` and
   `event_subscription_checkpoints`.

In Commercial Terms it needs `SELECT` on `platform_policy_documents`, and in Settlement on
`settlement_wallet_pages`, `settlement_wallet_spend_holds` and `event_store_events`.

## What it refuses and what it keeps

1. A payment the projection does not have yet is read from its own events, under the lock that whoever
   changes it holds. So are the disputes of one that was ever disputed: `disputes.rs` keeps the newest report
   of each, and one that is open goes before one that is lost.
2. Order inputs are asked for with `orderId`, once for each, or with `orderIds` and commas. None, or one
   that is blank, is 404 `validation_failed`, and one that is not there yet is 404
   `order_input_not_ready`.
3. A timeline is in the order things happened.
4. Without a fee policy in force the answer is the launch policy.
5. A read that names the writes it must see waits for the projections in `routes.rs`, which are all
   Payments'. One payment, and what the orders of a checkout cost, wait for the projection behind them
   alone. The TypeScript API waits for the
   same ones, unless `Chase-Sets-Read-Target-Context` names another context: then it waits for that
   context's.
6. What is stored and cannot be read is 500, and the answer does not say why: a history that no payment
   has, a fee policy, an order's photos. The TypeScript routes answer 400, except for
   an order's photos and an event of a type that nobody knows.
7. What a checkout costs never has a part paid from the balance. That needs the buyer's agreement to
   the current Terms of Service, and the ones that are published cannot be agreed to yet. A buyer who
   asks for it and has a balance is told so. So `checkout/status` does not wait for what buyers agreed
   to, as the TypeScript API does. `incumbent_tests.rs` fails once they can be agreed to.
8. A `HEAD` of the wallet fundings needs what its `GET` needs. The TypeScript route asks for
   `orders.manage` and refuses an agent.

## Proof

`deployables/platform-api/__tests__/native-payments-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
