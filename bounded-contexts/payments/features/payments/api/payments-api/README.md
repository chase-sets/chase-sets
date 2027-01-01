# Payments API

Thirteen reads of what an account pays, [the start of a payment](#starting-a-payment), five changes of its saved methods
and three of [the money it adds to its balance](#money-added-to-the-balance), under `/api/marketplace/account`,
[a refund that was set aside](#a-refund-that-was-set-aside), what [Stripe reports](#what-stripe-reports) of
payments and [how the platform is set up with it](#how-stripe-is-set-up), for the [native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `payments`. Both use the same tables and events, so
requests may be split between them. `PLATFORM_API_NATIVE_EXCEPT` with `payments:writes` leaves the changes and the
reports to the TypeScript API. One read and ten of the changes [ask Stripe](#what-asks-stripe), and only on a host
that has a key for it.

| Route                                                                              | Handler           |
| ---------------------------------------------------------------------------------- | ----------------- |
| `GET /account/order-inputs`                                                        | `orders.rs`       |
| `GET /account/checkout/status`                                                     | `checkout.rs`     |
| `GET /account/checkout/preview-status`                                             | `checkout.rs`     |
| `GET /account/checkout/recovery`                                                   | `checkout.rs`     |
| `GET /account/checkout/saved-instruments`                                          | `methods.rs`      |
| `GET /account/checkout/payment-start/{sessionId}`                                  | `payments.rs`     |
| `GET /account/marketplace-checkout-fee-policy`                                     | `fees.rs`         |
| `GET /account/payment-methods`                                                     | `methods.rs`      |
| `GET /account/payments/{id}`                                                       | `payments.rs`     |
| `GET /account/payments/{id}/timeline`                                              | `payments.rs`     |
| `GET /account/wallet-fundings`                                                     | `funding.rs`      |
| `GET /account/wallet-fundings/availability`                                        | `availability.rs` |
| `GET /account/wallet-fundings/{fundingId}`                                         | `funding.rs`      |
| `GET /payment-provider-mode`                                                       | `mode.rs`         |
| `POST /account/payments`                                                           | `starts.rs`       |
| `POST /account/checkout/recover`                                                   | `starts.rs`       |
| `POST /account/wallet-fundings`                                                    | `funding/till.rs` |
| `POST /account/wallet-fundings/{fundingId}/check`                                  | `funding/till.rs` |
| `POST /account/wallet-fundings/{fundingId}/refunds`                                | `funding/till.rs` |
| `POST /account/payment-methods/{instrumentId}/default`                             | `chosen.rs`       |
| `POST /account/payment-methods/{instrumentId}/remove`                              | `removed.rs`      |
| `POST /account/payment-methods/reconcile`                                          | `refreshed.rs`    |
| `POST /account/payment-methods/setup-sessions`                                     | `setups.rs`       |
| `POST /account/payment-methods/setup-sessions/{processorSetupReference}/reconcile` | `setups.rs`       |
| `POST /admin/refunds/{refundId}/resume`                                            | `resumed.rs`      |
| `POST /api/payments/provider/webhooks`                                             | `webhook.rs`      |

The host relays the rest: every other write, [some of what Stripe reports](#what-stripe-reports) and, unless the host
has a key for it, [what asks Stripe](#what-asks-stripe).

An agent also reads a payment at `/mcp`. The two tools and the address of a payment are in `agents.rs`, after
`mcp.ts`, and the host has seen who asks
([What agents find](../../../../../../deployables/platform-api/native/README.md#what-agents-find)). They tell a payment as
it is recorded, with what happened to it, and never ask Stripe. So they are answered here while the timeline is,
also on a host without a key for it. One that waits for its buyer to confirm it has a `payment_page_url` as well, the
page of the marketplace where the buyer does that (`CHASE_SETS_MARKETPLACE_ORIGIN`). An address that leaves a place empty
is refused in words, but after one that names another account.

Two more tools save another way to pay. The first has Stripe show a page of its own, where the owner enters it, and
the second says what came of that. They need what the two routes for a setup need, and are answered here while those are.

1. The key of the call is the id of the attempt, so the routes and the tool never use one id for two changes. The same
   call again tells the page that was made, and Stripe is not asked. Once that page was filled in, has expired or is
   23 hours old, the call is refused in words, and another page needs a new key.
2. A page that Stripe did not name with an `https` address is refused in words. The setup is stored all the same.
3. Whatever fails while a page is made is told as not confirmed. Where Stripe fails later, or its answer cannot be
   read, the agent is told that the setup could not be confirmed and that nothing was charged. Any other failure is
   told as an internal error. The log has its kind, without what Stripe said.
4. The agent is told how the method is shown and whether it can be used, and nothing that Stripe calls it.

## Who may read what

1. Payment methods and wallet fundings need `orders.view`. A guest reads the other nine with
   `guest-checkout.manage`.
2. Everything is of the session's account, except the fee policy, which is the same for everyone.
   Another account's payment is not found.
3. What confirms a payment with the provider is told only while the payment can be confirmed, and never to an agent.
   An agent is not told either where the provider goes on with a payment (`processor_redirect_url`, and the address in
   `buyer_action`). The host takes both out of [every answer to an agent](../../../../../../deployables/platform-api/native/README.md#what-a-caller-sees).
4. The provider's references for a saved method are never told. Checkout is offered only the methods it
   can use, without what the page that manages them shows besides.
5. Changing the saved methods needs `orders.manage`, also for an agent. To choose or remove one, or to set
   another up, the body names the account the caller was shown, and another one is 409 `account_changed`.
6. To add money, to ask how that stands and to have some of it paid back needs `orders.manage`. An agent is
   403 `funding_agent_forbidden`, whatever it may do besides.
7. To put a refund back in line an operator needs `support.remedies.retry`.
8. To start a payment needs `orders.manage`, or `guest-checkout.manage` for a guest, whose method is never saved. An
   account can start 10 in 10 minutes and an address 20, counted by each host for itself. More are 429 `rate_limited`.
9. While checkout is [closed](#settings), whoever may start a payment, and does not ask too often, is told 503
   `checkout_closed`. That comes before the request is read, anything is stored or Stripe is asked. A payment that is
   there can still be read, and what Stripe reports of it is taken in.
10. Checkout's quote of a cart asks what paying by card costs. The TypeScript asks
    `GET /account/checkout/preview-status` over HTTP. Checkout's native route calls `for_checkout.rs` instead,
    which is the same work for the same callers. It reads the fee policy in Commercial Terms and nothing else,
    and does so even where the environment does not name `payments`.

## How Stripe is set up

Anybody may read `GET /payment-provider-mode`, without signing in: whether the key is for tests or live, whether
payments and payouts go to Stripe, the deployment environment, and the time of the answer. It tells of the settings of
the process that answers, and Stripe is not asked. So this host answers only when it does all of that work itself: it
has the key, the secrets of both webhooks and a deployment environment the TypeScript API knows. Otherwise the
TypeScript API answers.

## Starting a payment

`POST /account/payments` pays for orders, and `POST /account/checkout/recover` tries again after a payment that did not
succeed. A payment is a stream of its own, `payments.payment-<id>`. The worker's
[reconciliation](../payment-reconciliation-runner/README.md) goes on with one that was left open here.

1. The same request again gets the payment that is there: by what it is started for (`sourceContext` and
   `sourceReferenceId`), by its orders, or by the reservation of one that is being made. For another amount, method or
   buyer it is 400 `active_payment_exists_for_order_set`.
2. A payment of the same orders that was declined can still be paid on Stripe's page. It is ended there first, and when
   Stripe does not say that it is over, or names another amount or currency, no other one is started.
3. An order is paid until its time to pay has passed, unless there was a payment for it before. The buyer names the fee
   they agreed to, and when it is another one by now, that is 409 `fee_quote_stale` with the new one.
4. A saved method has to be the account's own, ready and of the kind that was asked for. Its card may not have been
   declined too often: that is 429, and 503 when nobody can say.
5. The orders are reserved, then the payment, the operation that creates it and a claim of 60 seconds on that operation
   are one transaction, and only then is Stripe asked. The reservation is given back only while no payment is on record.
6. Stripe is asked once, under the key `payments:payment:<id>:create` and only while the claim holds. A saved method and
   a page of Stripe's are recorded with all that their request is made of, so the reconciliation can send the same one
   again. The request for a saved method names the types that method can have. A new card and what an agent was given to
   pay with are recorded nowhere, and nobody sends them a second time. A new card is marked as sent before it is.
7. A declined saved method, a new card that was never sent, and any request that Stripe calls invalid without naming a
   payment, make no payment: 409 `payment_creation_rejected`, and the orders are free. A declined new card is a payment
   that failed. Such a refusal counts only while the claim holds, because nothing else can have asked Stripe until then.
   What an agent was given to pay with is not ended by it.
8. When it is not known what Stripe made of it, or it was paid or canceled with another amount or currency, the answer
   is 409 `payment_creation_in_progress`, or `payment_start_ambiguous` for a new card. The payment stays on record as it
   is, and its orders stay reserved.
9. No part is paid from a balance here. A start or a recovery that asks for it is sent on to the TypeScript API, before
   anything is looked at or stored, when the person who pays agreed in the account to the Terms of Service in force. So
   it is when nobody can say whether they did. For anybody else none of the balance may be used, and all is paid by the
   method.
10. When Stripe fails before it is asked for the payment, which is while it makes the buyer's customer, the answer is
    400 `validation_failed`, and the orders are free. What else fails without a rule of its own is 500. With a new card
    both are 409 `payment_start_ambiguous`. Why is only logged. No log has a card, a token or what Stripe said.

## Changes of saved methods

1. The caller gives each choice, removal and setup an id, a random UUID in small letters. The change has a stream of its
   own, `payments.saved-checkout-instrument-attempt-<hash>`, with one event when it is begun and one when
   it is done. `attempts.rs` names it as `runtime.ts` does, so either host answers for what the other did.
2. For a choice, the rows, the note in `payments_saved_checkout_instrument_audit`, what is published of the
   methods and the end of the change are one transaction. It holds the locks of the change and of the account's
   methods, which everybody takes who changes either.
3. The same choice or removal again is answered with the method as it is now. The same id for another method, or by
   another actor, is 409 `attempt_conflict`. A method that is removed or another account's is 404.
4. Whatever fails is 503 `attempt_unconfirmed`, because the change may have been made. The same request
   again tells, and makes a choice if it was not.
5. A removal has Stripe detach the method once, without a key. Only the request that began it asks, so the
   same one again is 503 until the method is seen as removed here. The removal is stored and then told to
   others, each under the account's lock. A method that was removed already is told to others again, and
   Stripe is not asked.
6. A setup makes the account's customer at Stripe, if it has none, and a setup intent for a card or a bank
   account. Both have keys of their own. Only the request that began it asks, and the same one again gets the
   setup that was stored, or 503 when none was. The page that is left for afterwards has to be one of the site
   the request came to. Stripe is not told of it, because the account stays on our page.
7. What came of a setup is asked by its name at Stripe or by ours. One of another account is `null`, like one
   that saved nothing. The method is saved with what its owner agreed to, in one transaction with what is told
   of it. When Stripe fails, whether it answers with an error or not at all, that is 400 `validation_failed` in our own
   words. What else fails without a rule of its own is 500. Why is only logged, without what Stripe said. The
   TypeScript, here and where a payment is started, answers 500 when Stripe's answer ends early or is no JSON.
8. A refresh asks Stripe for every method that is not removed, up to eight at once. The TypeScript asks for all
   of them at once. Each is stored in a transaction that reads it again, so one that was removed meanwhile stays
   removed. When Stripe does not answer for one, the others are stored and the request is 500.
9. `payments.checkout-affordances-published` carries all of the account's methods. Where they are more
    than one event holds, there are several, and each has as many as fit of those that can still be used.
    Each `occurred_at` is when it was stored, a moment after its `publishedAt`. The TypeScript writes the
    same time into both.

## Money added to the balance

A payment that adds money to the balance of an account, by card or as a debit of a US bank account, is a stream of its
own, `payments.wallet-funding-<id>`. The policy `payments.wallet-funding-limits` says which of the two may be used.
Every step here is decided from its events and appended at the version that was read, up to six times. The worker's
[reconciliation](../../../wallet-funding/api/wallet-funding-reconciliation-runner/README.md) makes the same decisions.
`funding/reviewed.rs` is what operators do about refunds that wait for a person. The
[Settlement API](../../../../../settlement/features/payouts/api/settlement-api/README.md) has those routes and says what
they refuse.

1. `POST /account/wallet-fundings` without a `quoteFingerprint` only quotes: the fee, what is charged and an id.
   Nothing is stored. With the fingerprint and the id it starts that payment. A quote whose fee has changed is 409 with
   the new one.
2. An id whose payment was started answers with that payment, before the limits or the account are looked at. It has to
   be for the same account, amount, currency, method, saved method and quote, or it is 400 `funding_identity_conflict`.
3. From the moment it is reserved the amount counts against the limit of 30 days, and against the most an account may
   hold of added money, beside what its wallet has left of it. A new account has lower limits for one payment and for 30
   days. All of an account take turns for the reservation, so requests at once stay within the limits together. It no
   longer counts once it is sure that no payment came of it. A debit counts for as long as it takes, also after 30 days,
   and counts again when the bank turns out to be working on one that had been given up.
4. Only the request that recorded first that it would asks Stripe to create the payment, under the key
   `payments:wallet-funding:<id>:create`. Before that it looks at the wallet once more, because money may have come back
   to it. When the amount does not fit any more, the payment ends and Stripe is not asked. So it does, with 400
   `funding_balance_unavailable`, when the wallet or the reservations cannot be read within five seconds, when the
   reservation is gone, and when the request recorded more than a minute ago that it would ask. When Stripe does not
   confirm it, the answer is 201 with the outcome `reconciliation-required`, and the reconciliation finds out. Nothing
   here asks Stripe to create it again.
5. `POST …/check` asks Stripe how the payment stands and records it. It has what Stripe's form goes on with only while
   the account may still pay, and never for a debit that failed. Such a debit is cancelled at Stripe first, which would
   let it be tried again, and until that is confirmed the state is `unknown`. So it is when Stripe does not answer.
6. `POST …/refunds` has part or all of a payment paid back. The caller names each refund, and the same name again never
   asks for more. Settlement first sets the money aside in the account's wallet. Then the refund is claimed, and only
   the request that claimed it asks Stripe, under the key that was recorded with the claim. Then Settlement takes the
   money, or frees it when Stripe refused. A debit takes no new refund from 180 days after its quote on, which is 400
   `funding_bank_refund_expired`; its `refundBefore` says when that is.
7. An answer of Stripe's that leaves it open whether a refund was made stays open here. Stripe is then asked for its
   refunds, and never again to make this one. 202 tells how the refund stands, and 409 that it was refused.
8. No database connection is held while Stripe is asked. A rule that is not met is 400 with its code. Whatever else
   fails is 500 `funding_request_failed` or `refund_request_failed`, and why is only logged, without Stripe's words.

## A refund that was set aside

`POST /admin/refunds/{refundId}/resume` lets a refund go on that nobody sends any more, for the amount it was reserved
with. Nothing is sent from here. It is due at once for whoever sends refunds, and is sent under the key it has then.

1. The body gives a `reason` of 1 to 500 characters. It is kept with who asked and what was decided in
   `payments_reconciliation_runs`, also when the refund stays set aside. A refund nobody asked for is 404
   `refund_not_found`, and one that is in line or done is told as `not-parked`. Neither is kept.
2. Stripe is asked for all refunds of the payment, before the payment is locked and while no database connection is
   held. The refund is looked at again under the lock, and what is decided is one transaction.
3. A refund that Stripe holds already is finished with Stripe's reference: `at-processor`, or `completed` when it was
   on record as issued.
4. It goes on (`resumed`) only when every refund that Stripe holds of the payment is on record here. Each record answers
   for one of the same amount, by its reference or by the id it was asked for under.
5. It keeps its key while Stripe still knows that key and has refused neither the refund nor the key. Otherwise it gets
   a new one, since Stripe then holds no such refund.
6. Whatever leaves a doubt is 409 with the reason, and the refund stays set aside: Stripe does not answer, holds more
   than one or another amount, holds one that is not on record, or no longer holds one that was issued.

## What asks Stripe

`GET /account/payments/{id}?readProcessorStatus=1`, the start of a payment, the three changes of added money, a
refund that is put back in line and every change of saved methods but the choice of one are answered here only with a
secret key for the platform's account, `NATIVE_STRIPE_SECRET_KEY`. Without one they stay with the TypeScript API, and
the same read without the question is native either way. The [host's README](../../../../../../deployables/platform-api/native/README.md) says which keys it
takes. Of the read:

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

## What Stripe reports

The host takes reports in only with a key for Stripe and with the secret of the endpoint, `STRIPE_WEBHOOK_SECRET`.
Without either it leaves every report to the TypeScript API.

1. A report counts only when it is signed with the secret, or with one of those before it, within 5 minutes of
   now. Otherwise it is 400 `provider_webhook_signature_invalid` with the reason, and nothing is looked at.
2. Stripe sends a report again until it is answered with 200. What will never be taken in is 200 with `ignored`:
   another kind of event, or a capture of a payment that was canceled here. What cannot be done now is 400
   `provider_webhook_handler_failure`, for a payment nobody knows yet and a failing database alike, and for JSON that
   cannot be held here, such as half a character. That is logged as `payment_webhook_unreadable_json`. No answer and no
   log has Stripe's words, a card's or a customer's name there.
3. Money that is added to a balance has a stream of its own, and what is reported of it is recorded there and in no
   payment.
   1. It is known by the id Stripe keeps with it, or by Stripe's name for the payment on its page. Where only Stripe
      knows, it is asked for the payment intent (item 8).
   2. A capture is recorded whatever was reported before it, unless all of its money went back already. After a
      capture, a failure or a cancellation nothing else of the payment is. One that was canceled no longer counts
      against its account's limit. A debit that failed is recorded with one of three reasons and cancelled at Stripe once
      the report is on record. A capture or a cancellation of another amount or currency than was asked for is not
      recorded, and the reconciliation reports it.
   3. A dispute is recorded once for each way it goes, and one that ended stays as it ended. A fraud warning is
      recorded once and gives nothing back.
   4. A refund moves the refund that was asked for, if it says the same amount and name at Stripe. Otherwise it is kept
      for an operator, once. Settlement then takes the money, gives it back or frees it, after the report is on record.
      Where that fails, the reconciliation of wallet fundings does it.
   5. A refund that is reported paid after it failed settles nothing. Stripe is asked how it stands, and if it was paid
      after all an operator is told.
4. Stripe is asked for what a report does not say, such as who bears a charge, which method was saved or whose a
   payment intent is (item 8), before anything is locked and while no database connection is held.
5. An event is remembered by its id in the transaction of everything it changes. So it changes that once, at however
   many hosts it arrives. One that comes again is 200 with `inbox-conflict`.
6. The transaction holds a lock on what the report is about, then on the payment, then on the account. Everybody who
   changes a payment or an account's methods takes the same ones. The payment is decided from its own events, and the
   append names the version that was read.
7. A payment that was recorded before Stripe was asked for it learns from the first report what Stripe made, if the
   report names the payment and is of the kind that was asked for. After that only reports of the same reference count.
   A capture or a cancellation of another amount or currency than was asked for is not recorded. That is 200 with
   `ignored`, and the reconciliation reports it. A session that expired ends no payment here; the reconciliation
   finds that out too.
8. Refunds, disputes, reviews and warnings of a fraud name a payment intent alone, also for a payment that is known by
   its Checkout Session.
   1. When none but Stripe can tell whose the intent is, it is asked. A refund of ours always names its payment.
   2. When the payment has a session, Stripe is asked for the intent of that session. If it names none, the report is
      400.
   3. An intent that is not the payment's own changes nothing. That is 200 with `ignored` and the
      `failure_class` `handler-failure`, and is logged as `payment_webhook_reference_mismatch`.
   4. While the payment is still being made, the report is 400.
   5. What Stripe says of a session counts only while the payment still has that session once it is locked. Otherwise
      the report is 400, and is asked for anew when it comes again.
   6. Nothing is asked for an event that is in the inbox already.
9. A payment that failed can still be paid, unless another payment for one of its orders may collect, wallet credit
   was used for it, or some of the money went back already.
10. A dispute, a review and who bears a charge are stored once for each time Stripe tells something else of them. A
    warning of a fraud is stored once. A dispute that began as the bank's question can follow a refund of the whole
    payment. When Stripe says that it withdrew nothing for it, that is stored with it (`fundsWithdrawn: false`).
11. A saved method is kept with what its buyer agreed to, and others are told of all the account's methods in the
    same transaction. For an agent whose grant was revoked it is stored as removed. Stripe is then asked to detach it,
    once that is on record and under one key for good. When that fails, the reconciliation of payments does it.
12. A refund that was paid out is recorded with its request and with its payment in one transaction. It counts only
    when Stripe gave back what was asked for: all of it, or all but the part that goes back to a balance. Whatever
    else names a request of ours is `ignored`. A total that does not add up yet, and a request that is not here yet,
    are 400.
13. A refund that Stripe took and then did not make stays reserved and is set aside for an operator, with a record in
    `payments_reconciliation_runs`. While it is not known what Stripe made of the request, the report is 400.
14. When Stripe warns of a fraud and the charge is not in dispute, all that is left of the payment is given back. That
    is reserved with the warning, and Stripe is then asked for it once, under the refund's key. When that fails, the
    reconciliation of payments asks again with the same key. While a dispute is open that this payment's page does not
    show yet, the report is 400. After one that was lost nothing is given back, and an operator is told in
    `payments_reconciliation_runs` when the bank took only a part.
15. A declined card is counted by a digest of Stripe's print of it, once for each event, in a transaction of its own.
    More than the limit is logged (`rate-limit.exceeded`) without the card, and refuses nothing.

### Disputes whose report never arrived

The worker's `payments.reconciliation` ([its README](../payment-reconciliation-runner/README.md)) begins with them. It
runs `reconciliation.rs` of this crate, with the feature `native-postgres`.

1. Once an hour Stripe is asked for its reports of disputes, from 30 days to 15 minutes ago. Those that are not in the
   inbox are taken in as if they had just arrived, at most 20 an hour. Whichever of the two comes second changes
   nothing.
2. When Stripe does not answer, or not in a way that can be read, the next pass asks again. When it has more than 500
   reports, the newest 500 count, and an operator is told.
3. A report that names no payment here waits for a day. After that an operator is told once.
4. What cannot be recorded keeps none of the others back. It is tried again an hour later, and an operator is told.
5. After 15 seconds no further report is begun, so that the rest of the pass has its time. An operator is told
   (`dispute-reports-cut-short`), and the others follow an hour later. The TypeScript goes on until it is done.
6. What came of it is a row of `payments_reconciliation_runs`, of the kind `processor-dispute-reports`.

## Settings

1. `STRIPE_PUBLISHABLE_KEY`: the key a browser confirms a payment with. Required. It is public.
   [What asks Stripe](#what-asks-stripe) and [What Stripe reports](#what-stripe-reports) name the secrets.
2. `CHASE_SETS_RATE_LIMIT_PAYMENTS_CARD_DECLINE_FINGERPRINT_MAX` and `_WINDOW_MS`: how often a card may be declined,
   and in how long, before that is logged and the card refused for a new payment: 5 times in an hour. `_DISABLED`, or
   `CHASE_SETS_RATE_LIMITS_DISABLED` for every limit, stops the counting.
   `CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_ACCOUNT_*` and `CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_IP_*`
   say the same of payments that are started.
3. `MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL`, `MARKETPLACE_LISTING_PHOTO_STORAGE_KIND`,
   `CATALOG_ASSET_PUBLIC_BASE_URL`, `CHASE_SETS_RUNTIME_PROFILE` and `DEPLOYMENT_ENVIRONMENT`: as for
   [Ordering](../../../../../ordering/features/orders/api/ordering-api/README.md#settings).
4. `CHASE_SETS_CHECKOUT_CLOSED`: whether nobody may start a payment yet, as the TypeScript API reads it. Required, and
   whatever is not `0`, `false`, `no` or `off` closes.
5. `CHASE_SETS_TRUST_FORWARDED_HEADERS`: `true` where the proxy in front says which site a browser asked for.
6. `SETTLEMENT_PREPAID_BALANCE_ENABLED`, `NODE_ENV`, `PRODUCTION_WALLET_FUNDING_APPROVED`,
   `PRODUCTION_WALLET_FUNDING_REFERENCE` and `PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST`: whether money can
   be added at all, as the TypeScript API is told it. Nobody can while the first is not `true`; unlike this
   host, the TypeScript API takes no spaces around it. The last three count in production only, where nobody
   can add money without the approval and its reference. Production's values give them to both hosts from one
   list, and an empty list of accounts stands for every account.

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

For the choice of a method it needs besides:

1. `UPDATE` on `payments_saved_checkout_instruments`, and `SELECT` and `INSERT` on
   `payments_saved_checkout_instrument_audit`.
2. `INSERT` on `event_store_events`, and `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`.
3. `USAGE` on the sequence `event_store_events_global_position_seq`.

For what Stripe reports, and in part to put a refund back in line, it needs besides:

1. `SELECT` and `INSERT` on `payments_provider_webhook_events` and `payments_card_decline_events`, and those with
   `UPDATE` and `DELETE` on `payments_card_decline_counters`.
2. `SELECT`, `INSERT` and `UPDATE` on `payments_provider_idempotency_keys`, `payments_provider_operations`,
   `payments_saved_checkout_instruments` and `payments_work_claims`.
3. `SELECT` and `UPDATE` on `payments_payment_creation_reservations` and `payments_saved_checkout_setup_sessions`.
4. `SELECT` on `payments_payment_orders`, `payments_provider_customers` and `payments_revoked_agent_grants`.
5. `SELECT` and `UPDATE` on `payments_order_cancellation_refund_effects` and `payments_support_refund_effects`, and
   `SELECT` and `INSERT` on `payments_reconciliation_runs`.

For the other changes of saved methods it needs, besides what the choice needs:

1. `INSERT` on `payments_saved_checkout_instruments`.
2. `SELECT`, `INSERT` and `UPDATE` on `payments_provider_customers`, `payments_saved_checkout_setup_sessions`,
   `payments_provider_operations` and `payments_work_claims`.
3. `SELECT` on `payments_revoked_agent_grants`.

To start a payment it needs, besides what the reports need, `INSERT` on `payments_payment_creation_reservations` and
`payments_provider_customers`, and `SELECT` on `payments_account_risk_sources`.

For money added to the balance it needs, besides what the choice of a method needs, `INSERT` and `UPDATE` on
`payments_wallet_funding_creation_reservations`, and in
Settlement `INSERT` on `event_store_events`, `SELECT`, `INSERT` and `UPDATE` on `event_store_streams` and `USAGE` on the
sequence `event_store_events_global_position_seq`.

In Commercial Terms it needs `SELECT` on `platform_policy_documents`, in Settlement on
`settlement_wallet_pages`, `settlement_wallet_spend_holds` and `event_store_events`, in Identity on
`identity_accounts`, `identity_consents`, `identity_consent_current_states` and `event_store_events`, and in Ordering and
Fulfillment on
`event_store_events`, which only the waits read, to tell which events of a change Payments handles. For
them it needs `USAGE` on `event_store_events_global_position_seq` in each. The reads of what a
checkout costs and of whether money can be added also wait for what Identity's database has of what was agreed to, so
there it needs `SELECT` on the tables of point 3 above too.

## What it refuses and what it keeps

1. A payment the projection does not have yet is read from its own events, under the lock that whoever
   changes it holds. So are the disputes of one that was ever disputed: `disputes.rs` keeps the newest report
   of each, and one that is open goes before one that is lost.
2. Order inputs are asked for with `orderId`, once for each, or with `orderIds` and commas. None, or one
   that is blank, is 404 `validation_failed`, and one that is not there yet is 404
   `order_input_not_ready`.
3. A timeline is in the order things happened.
4. Without a fee policy in force the answer is the launch policy.
5. A read that names the writes it must see waits for the projections of Payments in `routes.rs`. One payment waits
   for the projection behind it alone. What a checkout costs waits for Identity's of what a person agreed to, and for
   that of the orders where it has any. What can be paid again waits for that of the payments too. Whether money can
   be added waits for that of the money added before, and for Identity's of accounts and of what each agreed to
   last. The TypeScript API waits for the same ones, unless `Chase-Sets-Read-Target-Context` names another
   context: then it waits for that context's.
6. What is stored and cannot be read is 500, and the answer does not say why: a history that no payment
   has, a fee policy, an order's photos. The TypeScript routes answer 400, except for an order's photos
   and for an event of a payment or a wallet that they do not know.
7. What a checkout costs has a part paid from the balance when the buyer asks for it: no more than the orders cost and
   than the account can spend now. The fee is for the rest, and where nothing is left there is none. It takes that
   the person who pays agreed in that account to the Terms of Service in force and did not take it back. Who did not is
   told so where there is a balance, and all of it is left to pay. An agent pays for the person it acts for, and a guest
   can agree to nothing.
8. A `HEAD` of the wallet fundings or of one needs what its `GET` needs. The TypeScript routes ask for
   `orders.manage` and refuse an agent.
9. One wallet funding is read from its own events, not from the page behind the list. Events that make no
   funding are 500, as in the TypeScript.

Whether money can be added is told with the first reason why it cannot:

1. The settings, in the order above, and in production the approval and the accounts it is for.
2. The account is not in good standing in Identity.
3. The Payments Terms, by the events of their activation. While they are in force, somebody has to have agreed to them
   for the account: `funding_payments_terms_required`, with a sentence that says where. In production nobody can add
   money while they are not in force.
4. The limits in force, or those of the launch. Those of an account (the most it may hold, and the lower ones of a
   new account) are `funding_account_limits_invalid` when they cannot be read, and those of every payment
   `funding_limits_invalid`. The TypeScript API keeps the latter for up to a second.
5. The account's wallet, which has to be read within five seconds: `funding_balance_unavailable`.
6. What the account asked to add in the last 30 days, and then what it may still hold.

A database that fails and terms with a history that no command writes are 500.

## Proof

`deployables/platform-api/__tests__/native-payments-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
`native-payments-stripe-parity.test.ts` does the same for what asks Stripe, with a stand-in for it on each side,
and compares every request the two send.
`native-payments-webhook-parity.test.ts` sends both the same reports, late, twice and many at once, and compares what
each stores as well. A host dies or loses a right while it stores one, and Stripe answers late, badly or not at all.
`native-payments-saved-parity.test.ts` does the same for the changes of saved methods. A removal, a setup and a refresh
are asked for many times at once, wait for each other and are cut short, and Stripe is asked for each no more than once.
`native-payments-resume-parity.test.ts` does it for refunds that were set aside. It also changes what is on record while
Stripe is asked, and compares what is stored of the refund, its operation, its claim and the decision.
`native-payments-funding-parity.test.ts` does it for money added to the balance, and compares the wallets at Settlement as
well. A host dies at each step of a payment and of a refund, and neither is asked of Stripe twice.
`native-payments-funding-told-parity.test.ts` does it for what Stripe reports of that money.
`native-payments-start-parity.test.ts` does it for payments of orders: every way to pay, whatever Stripe says to it, many
starts of the same orders at once, and a host that dies at each step. No payment is asked of Stripe twice.
