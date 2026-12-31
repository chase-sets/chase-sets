# Payments API

Thirteen reads of what an account pays and one change, under `/api/marketplace/account`, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `payments`. Both use the same
tables and events, so requests may be split between them. `PLATFORM_API_NATIVE_EXCEPT` with
`payments:writes` leaves the change to the TypeScript API. Only one read
[asks Stripe](#what-asks-stripe), and only on a host that has a key for it.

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
| `GET /account/wallet-fundings/availability` | `availability.rs` |
| `GET /account/wallet-fundings/{fundingId}` | `funding.rs` |
| `POST /account/payment-methods/{instrumentId}/default` | `chosen.rs` |

The host relays the rest: every other write, and a payment read with `readProcessorStatus=1` unless the host
has a key for Stripe.

## Who may read what

1. Payment methods and wallet fundings need `orders.view`. A guest reads the other nine with
   `guest-checkout.manage`.
2. Everything is of the session's account, except the fee policy, which is the same for everyone.
   Another account's payment is not found.
3. What confirms a payment with the provider is told only while the payment can be confirmed.
4. The provider's references for a saved method are never told. Checkout is offered only the methods it
   can use, without what the page that manages them shows besides.
5. Choosing the method an account pays with needs `orders.manage`, also for an agent. The body names the
   account the caller was shown, and another one is 409 `account_changed`.

6. Checkout's quote of a cart asks what paying by card costs. The TypeScript asks
   `GET /account/checkout/preview-status` over HTTP. Checkout's native route calls `for_checkout.rs` instead,
   which is the same work for the same callers. It reads the fee policy in Commercial Terms and nothing else,
   and does so even where the environment does not name `payments`.

## The method an account pays with

1. The caller gives each change an id, a random UUID in small letters. The change has a stream of its
   own, `payments.saved-checkout-instrument-attempt-<hash>`, with one event when it is begun and one when
   it is done. `attempts.rs` names it as `runtime.ts` does, so either host answers for what the other did.
2. The rows, the note in `payments_saved_checkout_instrument_audit`, what is published of the methods and
   the end of the change are one transaction. It holds the locks of the change and of the account's
   methods, which everybody takes who changes either.
3. The same change again is answered with the method as it is now. The same id for another method, or by
   another actor, is 409 `attempt_conflict`. A method that is removed or another account's is 404.
4. Whatever fails is 503 `attempt_unconfirmed`, because the change may have been made. The same request
   again tells, and makes it if it was not.
5. `payments.checkout-affordances-published` carries all of the account's methods. Where they are more
   than one event holds, there are several, and each has as many as fit of those that can still be used.
   Each `occurred_at` is when it was stored, a moment after its `publishedAt`. The TypeScript writes the
   same time into both.

## What asks Stripe

`GET /account/payments/{id}?readProcessorStatus=1` is answered here only with a secret key for the platform's
account, `NATIVE_STRIPE_SECRET_KEY`. Without one it stays with the TypeScript API, and the same read without the
question is native either way. The [host's README](../../../../../../deployables/platform-api/native/README.md)
says which keys it takes.

1. Stripe is asked for a payment its buyer may still have to do something for: one that Checkout confirmed
   without a form of Stripe's, and one by bank account that is not confirmed yet. Any other is told as it is
   recorded, and nothing is asked.
2. Stripe is asked by the reference on record. What it says counts only when it is of that reference and names
   this payment.
3. When Stripe says nothing, or nothing that can be read, the payment is told as it is recorded. Nobody is told
   what Stripe said, and it is not logged.
4. A deferred payment shows where its buyer goes on only while Stripe waits for that. `buyer_action` tells of the
   small deposits that confirm a bank account. Deposits that arrive after the year 9999 count as nothing said.
5. Nothing is stored, and no database connection is held while Stripe is asked.

## Settings
1. `STRIPE_PUBLISHABLE_KEY`: the key a browser confirms a payment with. Required. It is public. The
   webhook secrets stay with the TypeScript API, and [What asks Stripe](#what-asks-stripe) names the secret key.
2. `MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL`, `MARKETPLACE_LISTING_PHOTO_STORAGE_KIND`,
   `CATALOG_ASSET_PUBLIC_BASE_URL`, `CHASE_SETS_RUNTIME_PROFILE` and `DEPLOYMENT_ENVIRONMENT`: as for
   [Ordering](../../../../../ordering/features/orders/api/ordering-api/README.md#settings).
3. `SETTLEMENT_PREPAID_BALANCE_ENABLED`, `NODE_ENV`, `PRODUCTION_WALLET_FUNDING_APPROVED`,
   `PRODUCTION_WALLET_FUNDING_REFERENCE` and `PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST`: whether money can
   be added by card at all, as the TypeScript API is told it. Nobody can while the first is not `true`; unlike this
   host, the TypeScript API takes no spaces around it. No host in production is given the last three yet, and
   without them it refuses everybody there, whatever was approved. The render script has to name them first.

## Database access

The host reads `DATABASE_URL_PAYMENTS`, `DATABASE_URL_COMMERCIAL_TERMS`, `DATABASE_URL_SETTLEMENT` and
`DATABASE_URL_IDENTITY`, besides what every context needs. In Payments its login needs `SELECT` on:

1. `payments_payment_pages`, `payments_payment_creation_reservations`, `payments_provider_operations`,
   `payments_provider_idempotency_keys` and `payments_provider_webhook_events`.
2. `payments_order_inputs`, `payments_saved_checkout_instruments`, `payments_wallet_funding_pages`,
   `payments_wallet_funding_creation_reservations` and `platform_policy_documents`.
3. `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers`, `event_store_events`, `event_subscription_applications` and
   `event_subscription_checkpoints`.

For the change it needs besides:

1. `UPDATE` on `payments_saved_checkout_instruments`, and `SELECT` and `INSERT` on
   `payments_saved_checkout_instrument_audit`.
2. `INSERT` on `event_store_events`, and `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`.
3. `USAGE` on the sequence `event_store_events_global_position_seq`.

In Commercial Terms it needs `SELECT` on `platform_policy_documents`, in Settlement on
`settlement_wallet_pages`, `settlement_wallet_spend_holds` and `event_store_events`, and in Identity on
`identity_accounts` and `event_store_events`.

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
   has, a fee policy, an order's photos. The TypeScript routes answer 400, except for an order's photos
   and for an event of a payment or a wallet that they do not know.
7. What a checkout costs never has a part paid from the balance. That needs the buyer's agreement to
   the current Terms of Service, and the ones that are published cannot be agreed to yet. A buyer who
   asks for it and has a balance is told so. So `checkout/status` does not wait for what buyers agreed
   to, as the TypeScript API does. `incumbent_tests.rs` fails once they can be agreed to.
8. A `HEAD` of the wallet fundings or of one needs what its `GET` needs. The TypeScript routes ask for
   `orders.manage` and refuse an agent.
9. One wallet funding is read from its own events, not from the page behind the list. Events that make no
   funding are 500, as in the TypeScript.

Whether money can be added is told with the first reason why it cannot:

1. The settings, in the order above, and in production the approval and the accounts it is for.
2. The account is not in good standing in Identity.
3. The Payments Terms, by the events of their activation. While they are in force nobody can add money, because
   nobody can agree to the ones that are published; `incumbent_tests.rs` fails once they can be agreed to. In
   production nobody can while they are not in force either.
4. The limits in force, or those of the launch, and what the account asked to add in the last 30 days. Limits
   that cannot be read are `funding_limits_invalid`. The TypeScript API keeps them for up to a second.

A database that fails and terms with a history that no command writes are 500.

## Proof

`deployables/platform-api/__tests__/native-payments-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
`native-payments-stripe-parity.test.ts` does the same for what asks Stripe, with a stand-in for it on each side,
and compares every request the two send.
