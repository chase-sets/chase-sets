# Settlement API

Thirty reads of wallets, payouts and payout setup under `/api/settlement`, what a payout would
cost, how a seller's payout account is set up, the two policies behind them with four changes, the five
requests that adjust a wallet, ten more
things operators do about wallets and payouts, and what Stripe reports by itself, for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `settlement`. Both read the same
tables and write the same events, so requests may be split between them. The [routes that ask
Stripe](#what-asks-stripe) stay with TypeScript until the host has a key for it.
`settlement:writes` in `PLATFORM_API_NATIVE_EXCEPT` hands every change back.

| Route                                                      | Handler             |
| ---------------------------------------------------------- | ------------------- |
| `GET /account-status`                                      | `status.rs`         |
| `GET /wallet`                                              | `wallet.rs`         |
| `GET /wallet/entries`                                      | `wallet.rs`         |
| `GET /wallet/adjustments/{reference}`                      | `wallet.rs`         |
| `GET /wallet/prepaid-funding-candidates`                   | `prepaid.rs`        |
| `GET /wallet/prepaid-funding-candidates/{fundingId}`       | `prepaid.rs`        |
| `GET /wallet/prepaid/accounts/{accountId}`                 | `prepaid.rs`        |
| `GET /wallet/prepaid/attention`                            | `attention.rs`      |
| `POST /wallet/prepaid/kept-facts/{eventId}/set-aside`      | `kept.rs`           |
| `POST /wallet/prepaid/kept-facts/{eventId}/return`         | `kept.rs`           |
| `POST /wallet/prepaid/funding-refund-attention/{fundingId}/{index}/acknowledge` | `fundings.rs` |
| `POST /wallet/prepaid/funding-refunds/{fundingId}/{refundId}/recheck` | `fundings.rs` |
| `POST /wallet/prepaid/funding-refunds/{fundingId}/{refundId}/settle-outside-refund` | `fundings.rs` |
| `POST /wallet/negative-balances/evaluate-collections`      | `collections.rs`    |
| `GET /payout-readiness`                                    | `readiness.rs`      |
| `GET /payout-setup/progress`                               | `readiness.rs`      |
| `POST /payout-setup/embedded-session`                      | `onboarding.rs`     |
| `POST /payout-setup/account-management-embedded-session`   | `onboarding.rs`     |
| `POST /payout-setup/notification-banner-session`           | `onboarding.rs`     |
| `POST /payout-setup/refresh`                               | `onboarding.rs`     |
| `GET /payouts`                                             | `payouts.rs`        |
| `GET /payouts/{id}`                                        | `payouts.rs`        |
| `GET /payouts/{id}/timeline`                               | `payouts.rs`        |
| `GET /payouts/quick-amounts`                               | `payouts.rs`        |
| `POST /payouts/preview`                                    | `preview.rs`        |
| `POST /payouts`                                            | `request.rs`        |
| `GET /payouts/reconciliation`                              | `operations.rs`     |
| `GET /payouts/reconciliation/runs`                         | `operations.rs`     |
| `POST /payouts/reconciliation/run`                         | `jobs.rs`           |
| `GET /payouts/reconciliation/jobs/{jobId}`                 | `operations.rs`     |
| `GET /payouts/reconciliation/jobs/{jobId}/events`          | `operations.rs`     |
| `GET /payouts/provider-idempotency`                        | `operations.rs`     |
| `GET /payouts/platform-balance-forecast`                   | `health.rs`         |
| `GET /money-health`                                        | `health.rs`         |
| `GET /provider-health`                                     | `health.rs`         |
| `POST /provider/money-movement/webhooks`                   | `webhook.rs`        |
| `GET /accounts/{accountId}/payout-review-hold`             | `holds.rs`          |
| `POST` and `DELETE /accounts/{accountId}/payout-review-hold` | `holds.rs`        |
| `GET /accounts/{accountId}/support-holds`                  | `support_holds.rs`  |
| `POST /accounts/{accountId}/support-holds/{supportRequestId}/release` | `support_holds.rs` |
| `GET /wallet-adjustments`                                  | `adjustments.rs`    |
| `GET /wallet-adjustments/{adjustmentId}`                   | `adjustments.rs`    |
| `GET /wallet-adjustments/reconciliation`                   | `reconciliation.rs` |
| `GET /wallet-adjustments/accounts/{accountId}/summary`     | `adjustments.rs`    |
| `GET /wallet-adjustments/accounts/{accountId}/adjustments` | `adjustments.rs`    |
| `GET /wallet-adjustments/accounts/{accountId}/ledger`      | `wallet.rs`         |
| `POST /wallet-adjustments/preview`                         | `adjusting.rs`      |
| `POST /wallet-adjustments`                                 | `adjusting.rs`      |
| `POST /wallet-adjustments/{adjustmentId}/approve`          | `adjusting.rs`      |
| `POST /wallet-adjustments/{adjustmentId}/reject`           | `adjusting.rs`      |
| `POST /wallet-adjustments/{adjustmentId}/reverse`          | `adjusting.rs`      |
| `GET` and `POST /clearance-policy`                         | `policies.rs`       |
| `GET` and `PUT /clearance-policy/{id}`                     | `policies.rs`       |
| `GET` and `POST /payout-bounds-policy`                     | `policies.rs`       |
| `GET` and `PUT /payout-bounds-policy/{id}`                 | `policies.rs`       |

[`native-policy-documents`](../../../../../../infrastructure/platform-policy/native-policy-documents)
reads and stores the documents of the two policies. What they hold is checked by
[`clearance-window-backend`](../../../wallets/read-model/clearance-window-backend) and
[`native-payout-policy-windows`](../../read-model/native-payout-policy-windows), which also know what
each was at launch.

An adjustment is read from a body in `asking.rs`, decided in `adjustment.rs` and governed by the two
policies in `rules.rs`. The wallet it moves money in is folded and decided by
[`fulfillment-source-runner`](../../../wallets/integrations/fulfillment-source/fulfillment-source-runner).
`signals.rs` counts and logs what was done, as the TypeScript does. A seller's payout account is read from what
Stripe says in `account.rs`, looked at again and stored in `setup.rs`, and made and shown in `onboarding.rs`.
What Stripe reports is read in `webhook.rs` and taken in by `reported.rs`, with the rules of
[`payout-reconciliation-runner`](../payout-reconciliation-runner), which asks Stripe about the same payouts.
`notice.rs` tells a seller that their payouts go somewhere else. A payout is asked for and sent in `request.rs`,
which answers with the payout as its own events have it (`snapshot.rs`) and closes one that fails as
`reported.rs` does.
What operators do about refunds of added money is Payments' to decide: `fundings.rs` hands it to
[`payments-api`](../../../../../payments/features/payments/api/payments-api).

An agent also reads the wallet, its entries and the payouts of the account it acts for at `/mcp`, asks for a payout,
has the payout account looked at again and has Stripe open the page on which it is set up. An operator's agent reads
what waits in added funds and what holds an account's sales, sets a kept fact aside, gives it back and releases a hold.
The twelve tools and two addresses are in `agents.rs`, after the three `mcp.ts` and
`support-hold-operator-release-mcp.ts`, and the host has seen who asks and keeps the keys
([What agents find](../../../../../../deployables/platform-api/native/README.md#what-agents-find)). They need what the
routes that say or do the same need. No route opens Stripe's page, which needs what a look at the setup needs.

1. A wallet is told without `spendable_balance_amount`, and what waits without the refunds of Payments.
2. A `limit` or an offset that is too small is refused in words, where a route takes the nearest one it can.
3. A tool takes a payout only by an id that starts with `pyo_`. The address takes any. An address that
   leaves a place empty is refused in words, but after one that names another account.
4. What an operator is refused is an answer with `outcome` `refused` and a `reason`, as the routes for kept facts have
   it. An event that one of these changes stores has no trace.
5. The payout account is told as it is recorded, without what a seller has to do next, which the routes add.
6. Stripe is never given an agent's key for the page. Its own is made of the account and a digest of that one, so that
   two sellers never share one. Where the page goes on to has to be an `https` address.
   The page opens once and closes within minutes, so the same call again has Stripe open another one, under a key of
   its own and without saying again where the seller is reached. The setup is looked at and recorded as at first.
7. An agent whose look at the setup or whose page fails at Stripe hears the sentence of the routes, and the same call
   again is told it again. Where Stripe did not clearly refuse, it may have done what it was asked. Then the agent is
   told that the outcome is unknown, and the key stays used: after a status 408, 409 or from 500 on, when no whole
   answer came, and when the answer does not say what it has to. Codes that Stripe gives with a status are not looked
   at.
8. A host without an account at Stripe leaves the three tools that ask it to the TypeScript API.

The host relays every other request under `/api/settlement`: the other changes, and these reads.

1. The routes of [What asks Stripe](#what-asks-stripe), unless the host has a key for it, and
   [what Stripe reports](#what-stripe-reports), unless it also knows how that is signed.
2. `/payouts/reconciliation/jobs/{jobId}/events`, a [stream](../../../../../../deployables/platform-api/native/README.md#streams), unless the host is told where
   streams are counted (`PLATFORM_CONTROL_DATABASE_URL`).
3. `/wallet/staging-proof-credits/{accountId}` is for staging only.

The [seller desk](../../../../../marketplace/features/seller-desk/api/seller-desk-api/README.md) of
Marketplace asks `payouts.rs` for the payouts that are held up, which are the `blocked_payouts` of the
summary. With more than 250 open payouts neither tells any.

## Who may read what

1. The first ten and the lots of added funds need `payouts.view` and read only what belongs to the
   session's account. Another account's payout, adjustment or lot is not found. A payout, and what one would cost,
   is asked for with `payouts.request`, of the same account only.
2. Unfinished payouts, runs, jobs, the platform's balance, the health of money and that of the provider
   need `payouts.reconcile` or `payouts.platform.view`, and idempotency keys need
   `payouts.reconcile`. Without `payouts.platform.view` a caller sees the payouts, jobs and keys of
   their own account, and is told nothing of closed accounts. One account's added funds, what waits for a person
   in them, kept facts, refunds of them and collections need `payouts.reconcile`, whichever account they are of. So does a run,
   which looks at the payouts of the account its operator is signed in to.
3. A review hold and what holds an account's sales are read with `payout-review-holds.manage` or
   `payouts.platform.view`. Changing the first and releasing one of the others need
   `payout-review-holds.manage`. Payout setup is begun, managed and refreshed with `payouts.setup`, and
   what Stripe still wants to know is shown with `payouts.view`, always for the session's account.
4. Every read under `/wallet-adjustments` needs `wallet-adjustments.view` and reads any account. A
   preview and a request need `wallet-adjustments.create`, an approval and a rejection
   `wallet-adjustments.approve`, and a reversal `wallet-adjustments.reverse`. Whoever requests,
   approves or asks for a reversal has to have signed in as lately as the controls policy says, 15
   minutes at launch, or is answered 401 `step_up_required`. An agent never signed in.
5. Nobody decides about their own money, whichever account they are signed in to: not a review hold on an
   account they belong to, a hold on a sale such an account is part of, or an adjustment of its wallet. While it
   cannot be told which accounts those are, the answer is 503 `operator_accounts_unavailable` and nothing is
   stored.
6. A policy is read with `payouts.platform.view` and changed with `payouts.manage`.
7. The provider's codes and words are for operators. An account reads why a payout failed in
   Settlement's own words (`seller.rs`), and no description of an adjustment or of a payout that
   came back.

## Settings

`SETTLEMENT_PREPAID_BALANCE_ENABLED`: whether Settlement holds added funds, which `attention.rs` tells. While it does
not, no refund of them is settled. It is on when it is `true` and must be what the TypeScript API is told, which, unlike this host, takes no spaces
around it.

## Database access

The host reads `DATABASE_URL_SETTLEMENT`, `DATABASE_URL_IDENTITY` and `DATABASE_URL_PAYMENTS`, besides what every
context needs. In Payments its login needs `SELECT` on `payments_wallet_funding_pages`,
`payments_wallet_funding_creation_reservations` and `platform_policy_documents`. The last two also say when money
an account added can be spent, for the wallet and the account status. In Settlement it needs `SELECT` on:

1. `settlement_wallet_pages`, `settlement_ledger_entry_pages`, `settlement_wallet_adjustment_pages`,
   `settlement_wallet_spend_holds`, `settlement_support_holds`, `settlement_support_hold_releases` and
   `settlement_support_hold_operator_releases`.
2. `settlement_payout_pages`, `settlement_payout_readiness_pages`,
   `settlement_provider_idempotency_keys`, `settlement_provider_operations`,
   `settlement_reconciliation_runs`, `settlement_payout_reconciliation_jobs` and
   `settlement_payout_reconciliation_job_events`.
3. `platform_policy_documents` and `platform_policy_document_history`, and `event_store_events`, for
   review holds and for money an account added.
4. `settlement_wallet_prepaid_items`, `settlement_wallet_funding_kept_facts` and
   `settlement_wallet_funding_kept_fact_actions`.
5. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

In `DATABASE_URL_IDENTITY` it needs `SELECT` on `identity_user_memberships`, `event_store_events`,
`event_projection_group_generations`, `event_projection_blocked_streams`, `event_projection_recovery_markers`,
`event_subscription_checkpoints` and `event_subscription_applications`, for the accounts an operator belongs to.
`event_store_events` also says how old an account is, which decides how long its added money waits.
With a key for Stripe it also needs `SELECT` on `identity_accounts` there, for the closed accounts of
`/money-health`, and on `identity_users`, for where a seller is reached.

In `DATABASE_URL_MARKETPLACE` and `DATABASE_URL_INVENTORY` it needs, for the waits, `SELECT` on
`event_store_events` and `USAGE` on `event_store_events_global_position_seq`.

For the changes it also needs `SELECT` on `event_store_streams`, `INSERT` on that and on
`event_store_events`, `UPDATE` on `event_store_streams`, and `USAGE` on the sequence
`event_store_events_global_position_seq`. A run needs `INSERT` on
`settlement_payout_reconciliation_jobs`, and `SELECT` and `INSERT` on
`settlement_payout_reconciliation_job_events` and `settlement_payout_reconciliation_work_units`. Kept
facts need `UPDATE` on
`settlement_wallet_funding_kept_facts`, `INSERT` on `settlement_wallet_funding_kept_fact_actions` and
`USAGE` on the sequence `settlement_wallet_funding_kept_fact_actions_action_sequence_seq`. Whatever looks at a
payout account at Stripe, which a preview and a report may do, needs `SELECT`, `INSERT` and `UPDATE` on
`notification_outbox` and `USAGE` on the sequence `notification_outbox_outbox_id_seq`. What operators do
about refunds of added money needs in Payments `SELECT` and `INSERT` on `event_store_events`, `SELECT`, `INSERT` and
`UPDATE` on `event_store_streams`, and `USAGE` on the sequence `event_store_events_global_position_seq`. What Stripe
reports also needs `SELECT`, `INSERT` and `UPDATE` on `settlement_provider_operations` and
`settlement_provider_idempotency_keys`, `SELECT` and `INSERT` on `settlement_money_movement_webhook_events`,
and `SELECT` on `settlement_work_claims`. A payout needs `SELECT`, `INSERT`, `UPDATE` and
`DELETE` on `settlement_payout_request_idempotency`, and `SELECT`, `INSERT` and `UPDATE` on `settlement_work_claims`,
`settlement_provider_operations` and `settlement_provider_idempotency_keys`.

## What it refuses and what it keeps

1. A page of entries or payouts has 1 to 250 rows, 50 unless asked. A list of unfinished payouts has
   up to 500 rows, and a list of runs or keys up to 100. A limit out of range is held within it.
2. Under `/wallet-adjustments` a limit or an offset out of range is 400 `validation_failed` with the
   field, and a page has at most 100 rows.
3. A limit or an offset that is no whole number is 400: `validation_failed` under
   `/wallet-adjustments` and `invalid_query` elsewhere. So is an offset of 2^63 or more.
4. The summary of open payouts covers 250. With more it says that it is incomplete and names none.
5. Quick amounts go by the payout bounds in force when they are asked for, and by the launch bounds
   where there are none. Bounds that cannot be read are 500, and so is a wallet that is not in US
   dollars. The parity spec pins where these statuses are not the TypeScript route's.
6. A timeline tells everything there is of a payout, in the order it happened.
7. A database that fails and a row that cannot be read are 500.
8. A read that names the writes it must see waits for the projections in `routes.rs`.
   `settlement-fulfillment-source-projection` is not among them: only the workers know whether it
   runs, and the TypeScript API does not wait for it either.
9. What a wallet can spend is on its page unless it has added money. Then it is folded from
   all of the wallet's events, 500 at a time. TypeScript starts from the wallet's last snapshot, so
   it reads fewer events of a long history; the answer is the same.
10. A policy without a document in force is told as it was at launch, with `fallback` for its source. Of
    two in force the one that begins last is told, then the one revised last. It is read again for every
    request, where the TypeScript API keeps one for up to a second.
11. A document in force that holds no such policy is 400 `validation_failed`, as in the TypeScript, and
    one with a value nobody can take for a text or a number is 500. `/{id}` tells a document as it is
    stored, and only one of its own policy.

12. Added money is told from the wallet's own events, folded like in 9, whether Prepaid Balance
    is on or off. The account pages through its lots by a cursor and the version of the wallet its first
    page told: 409 `prepaid_funding_candidates_changed` when the wallet has moved on since, and 400
    `prepaid_funding_candidates_invalid` for a page nobody can turn to. One lot by its id is 404 until the
    wallet's page has its entry too.

13. What waits for a person in added funds is told in lists of 1 to 200, 50 unless asked, each with an offset
    of its own. One that is no number counts as not given, and an offset of 2^63 or more is 500, as in the
    TypeScript. When Payments cannot be read, its part is `null` with the status `unavailable`, Settlement's
    own is told all the same, and the reason is logged.

### What asks Stripe

`ASKING_STRIPE` in `routes.rs` lists the routes. The host answers them only with a secret key for the
platform's account, `NATIVE_STRIPE_SECRET_KEY`. Without one it leaves them to the TypeScript API, whatever
`PLATFORM_API_NATIVE_CONTEXTS` names. The [host's README](../../../../../../deployables/platform-api/native/README.md)
says which keys it takes.

1. The balance is asked for once, with no database connection waiting for it. An answer that is a refusal, is
   not whole within 10 seconds or cannot be read is 500, and nobody is told what Stripe said. Before a payout it
   is 400, with the words for a payout that cannot be made at the moment.
2. A balance without a list of what is available, and an entry without an amount, have nothing, as in the
   TypeScript. An amount that is no whole number is 500, where the TypeScript works something out of it.
3. `/money-health` shows 25 rows of each list, 10 runs, and how many owe money or were closed with some left.
   When closed accounts cannot be read it says `unavailable` for them and tells the rest.

What `/wallet/prepaid/funding-refunds` asks is under [what it refuses](#what-it-refuses-and-what-it-keeps).

Of what a payout would cost:

1. The amount is what the body says, or the least or the most there may be with `amountSelection`. A body that is
   no JSON is 500, as in the TypeScript, and an amount that is none is 400 `validation_failed`.
2. The answer names the fee by the policy in force, with what the first payout of a month in UTC costs beside it,
   what is left for the seller, and every reason why the payout cannot be asked for now. Nothing is reserved.
3. A setup that is whole but was not looked at for 30 days is looked at first, unless something else about it is
   in the way. Which account Stripe is asked for comes from the seller's own record alone. It has to be the one
   on record and, where Stripe names an owner, the seller's; otherwise nothing is stored.
4. What Stripe says of it is appended to the seller's own stream, and is what the answer goes by. The version is
   read before Stripe is asked. When another writer is first, what Stripe said is older than what is on record, so
   Stripe is asked again, five times in all. After that, or when Stripe cannot say it, the answer has the reason
   `payout-setup-refresh-required`, and it is safe to ask again.
5. Stored rows, a policy or a month that cannot be read are 500, where the TypeScript answers 400.
6. Another bank account or card than before starts the day in which no payout may be asked for. When Stripe thinks
   something else of the same one, such as that it is verified, that is no change. No log holds the id Stripe gave the
   account.
7. Payouts go to the default for US dollars, else to a default for another currency, else to the first by its id. An
   account of Stripe's second interface does not say what it can be paid out to, so that is asked for once the account
   answered: up to five pages of 100, until the default for US dollars is found. An answer that does not say it in full
   is as none, and never an account without a bank account.
8. A closed account is paid out to no more, whatever else Stripe says of it, and is not asked what it can be paid out
   to. Where payouts are active but there is no bank account or card, `external_account` is among what is missing.

Of a payout:

1. Everything that may be in the way of it is looked at first, in the order of the TypeScript, and is 400 with one
   sentence. Nothing is stored for one that is refused, except how the seller's account is. The platform has to have
   what is sent, less only the fee that every payout costs.
2. A seller whose payouts go somewhere else since less than a day is answered 400 `step_up_required`. Nothing in the
   request changes that. The wait is judged by the time of the request.
   1. The record may not know of a change yet. So Stripe is asked how a setup is that is whole on record, as for a
      refresh, once the key is taken and before anything is stored. While a seller waits already, only a setup that is
      older than 30 days is asked for.
   2. When that is not found out, it is 503 `payout_destination_unavailable`. Nothing is stored, the key is given
      back, and it is safe to ask again.
3. An `Idempotency-Key` of up to 255 characters stands for one payout of one amount. It is taken before anything else
   is looked at, for an amount of at most 9999999999.99. Without a key every request is a payout.
   1. Whoever sends a key again whose payout is stored is told of that payout as it is now, and nothing else happens.
      With another amount it is 400.
   2. Whoever sends one again whose payout is not stored yet makes that very payout: everything is looked at again, and
      it is stored under the same id. So requests with one key store one payout at most, and each of them answers with
      it. With another amount, or with none, it is 503 `payout_request_unconfirmed` and nothing else happens.
   3. A payout is stored only while its key names it, and the key is given back only while the payout is not stored.
      Both lock the key's row first. A request is refused only once its key is given back, and then nobody can store
      that payout any more: whoever takes the key next asks for another one.
   4. When the key names another payout or is gone by then, nothing is stored, and the payout of the same amount that
      the key stands for is the answer, or 503. The same when a request that is refused cannot give its key back.
   5. Where something cannot be read, the request is 503 and the key stays. Sent again, it goes on with its payout.
4. The month that counts the payout, the payout, and what it takes from the wallet are stored together, at the
   versions that were read, up to five times. Which payout is the first of a month, and what it costs, is decided
   there. When the database does not say whether they were stored, the request looks for the payout for up to five
   seconds. If it is there, the request goes on with it. If not, it takes the payout's stream without an event, which
   waits for a write that is still under way; then nothing can store the payout any more, and the request is 400, or
   tries again when it has no key. If neither can be told in time, it is 503 `payout_request_unconfirmed`.
5. What is sent and the fee are two entries of the wallet, each under a name made of the payout's. They take only
   what no active hold reserves, and the wallet's own events say how much that is, whatever its pages say. When it
   is not enough for both, the request is 400, nothing is stored, and Stripe is not asked.
6. Then the request takes the hold on the payout that the workers' check takes as well, for two minutes at a time.
   Before each request to Stripe it puts on record what it asks for, and renews the hold. Without the hold it asks
   for nothing, and tells of the payout as far as it knows it. Nor does it ask when the record says that somebody
   asked for the transfer or the payout before, whatever became of that: it may have been done without an answer. The
   check looks at Stripe, and settles it.
7. Stripe is asked for a transfer to the seller's account, for that account to pay out only when it is told to, and
   for the payout. Each has an idempotency key for good, made of the payout's id, and none is asked for twice here.
8. When Stripe says that it will never do it, the payout fails: the transfer comes back to the platform first, and
   then the wallet gets its money. After any other failure, or an answer that is lost or cannot be read, the payout
   stays `requested` and is answered 201. What was asked for is on record, and the workers' check finds out from
   Stripe what became of it.
9. A request goes on when its caller leaves. When the host stops halfway, whatever is on record by then is what the
   workers' check goes on from.
10. Once the payout is stored it is answered 201, as far as it is known, whatever fails. The log then says that it was
   left to reconciliation, which is the workers' check. Before that, a database that fails is 503
   `payout_request_unconfirmed`, because nobody may take it for a refusal and ask under another key. So is a body
   that is `null`, and so are rows that nobody can read, where the TypeScript answers 400. The record of a request
   to Stripe that failed says which kind of failure it was, and has Stripe's own words only when those are its last.
   No answer and no log has them.

Of a seller's payout account:

1. Which account at Stripe is a seller's comes from their own record alone: their page, or their own events while the
   page names none. Where there is none, one is made for them. Every request to make it has the same idempotency key
   and, for the same address, the same words, so asking again after a lost answer finds the account that was made. Its
   name is stored before a form for it is asked for, and from then on that account is used.
2. Stripe forgets such a key. Once the seller's id is 23 hours old, or 29 days for the second interface, the accounts at
   Stripe are read first, and an open one that names the seller is theirs. For a newer seller they are read only when
   Stripe refuses to make one. Several open ones, one that names somebody else when it is asked for, and a list that
   cannot be understood are refusals, and none is made. The list is read for 4 seconds and 100 pages at most. If there
   was more, one is made, and `payout-account-lookup-incomplete` is logged.
3. An account that names another owner at Stripe is refused, and so is a first one that names nobody. An account
   that names nobody counts for the seller who has it on record. An id in the body of a refresh can only confirm the
   one on record: another one is 400, and Stripe is not asked.
4. The seller's address is the one Identity shows them, or else `contactEmail` of the body. Stripe is told of it
   before a form is shown. An address that Identity cannot read is as none, and no log holds one.
5. How the account is, as Stripe says it, is appended to the seller's own stream at the version that was read before
   Stripe was asked, once for a refresh, and before and after the address is told for a form. When another writer was
   first, Stripe is asked again, five times in all, and no second form is made for it. After that it is a refusal, and it
   is safe to ask again.
6. A form is shown by a secret that Stripe gives out, which is answered and neither stored nor logged. Each has an
   idempotency key of its own.
7. Whoever changes their account in Stripe's form has to have signed in within 15 minutes. Otherwise it is 400
   `step_up_required`, whether they have an account or not. An agent never signed in.
8. Everything that fails is 400 `validation_failed` with one sentence, which says neither what Stripe said nor what
   failed. The log and the count say which kind it was. No connection to the database waits for Stripe.

Of a kept fact, which is a report from Payments that could not be applied to a wallet yet:

1. An operator says why, in 1 to 500 characters; without that it is 400 `validation_failed`. The reason, who
   gave it and when are recorded by the statement that changes the fact. No money moves.
2. A fact is set aside once it has failed three times, unless a pass may still be applying it or the wallet
   shows it already. Otherwise it is 409 with the reason: `not-failing`, `being-applied` with `retry_at`,
   `already-applied`, `already-held`, or `changed`.
3. Returning one returns every fact an operator set aside for the same funding, to be applied again. It is
   409 `not-set-aside` where there is none.
4. Sent twice, the second is told what the first did, and nothing is recorded again.

Of a refund of added money that waits for a person:

1. An operator says why, in 1 to 500 characters, which is kept with who they are and when. Without that, with ids that
   are none, and with lists of them that are empty where they may not be, name one twice or have more than 50, it is
   400 `validation_failed`, and nothing is read.
2. A recorded matter is taken on by the first who does. It stays on record and holds what it held, and whoever asks
   later is told who that was. This asks nothing of Stripe.
3. A refund that Stripe refused to make can be looked at again. Stripe's whole list of the payment's refunds decides,
   as for the scheduled check: the money goes back to the balance, the refund goes on, or it stays held and the answer
   names the other refunds that keep it. Stripe is never asked to make it again.
4. Refunds that somebody made at Stripe can be taken off the added money instead, and the refund that was held for
   them ends in the same commit. The request has to name every one of them, and each has to be paid. Otherwise it is
   409 with the reason, and nothing has changed.
5. So is one while a debit that somebody posted by hand since the money came may have stood for them already, 409
   `outside_refund_adjustment_review_required` with those debits. One that was reversed, or is a reversal, does not
   count, nor does one the request names in `unrelated_adjustment_ids`.
6. What is asked of the balance is on record in Payments first. When Stripe's list or the balance cannot be read it is
   503. The same request can be sent again, which finds out first whether the balance shows it. No refund comes off
   twice.
7. Where another request settled it with other refunds, it is 409 `refund_outside_settlement_already_settled` with
   those. A refund that is not on hold, or has moved on, is 409, and one that is not there 404. A payment that is not
   there is 400 for a matter.
8. When others were first each time, it is 409 `conflict`. A payment whose events cannot be read is 500.

Of collections:

1. The accounts are those whose page says that they have owed at least the threshold for the days of grace,
   100.00 and 14 unless asked otherwise, and at most 250 of them, or up to 1,000. The wallet's own events
   decide, so one that has collections open already is counted as skipped, whatever its page says.
2. Each account is stored by itself, as the operator who asked. When one is refused the answer is 400
   `validation_failed`, those before it stay as they are, and it is safe to ask again. Another writer who was
   first is such a refusal, and is not tried again by itself.
3. A database that fails and a history nobody can read are 500, where the TypeScript answers 400 with the
   database's words. What the caller sent and the database cannot read is 400 in those words here too.

Of a review hold, whose rules are in
[`native-payout-review-hold`](../../../wallets/api/native-payout-review-hold), with which the action on a risk alert
places one too:

1. An operator says why, in 1 to 500 characters, and may name a source. Without a reason, or with a source
   that is no text, it is 400 `validation_failed`. Who decided is kept with the event.
2. The hold's own events decide, not a page. Holding an account that is held, or releasing one that is
   released, stores nothing and answers `noop`, so a request may be sent again. The first release of an
   account nobody has decided about is stored.
3. On an account the operator belongs to it is 403 `authorization_forbidden`, also where it would store nothing.
4. When somebody else decided first it is decided anew on what they left, up to four times, and is 400 then.
5. A body that is no JSON asks for nothing, and one with half of a surrogate pair counts as such here. A
   database that fails is 500, where the TypeScript answers 400.

Of a hold on a sale:

1. The list has what holds an account's sales now, longest first: at most 100, and how many there are in all.
   `releasable` is true for a fraud warning, a lost dispute and a support request that closed. Everything else
   ends its own hold.
2. A release names the version of the hold the operator saw, and says why in 1 to 500 characters. A hold that
   changed since is 409 `hold_changed`, one that ended 409 `hold_ended`, and one whose dispute, review or
   request still runs 409 `hold_in_progress`. A hold on a sale of an account the operator belongs to is 403.
3. It moves no money, and ends no later version of the hold: when the dispute or the request moves on, the sale
   is held again.
4. Sent twice, the second is answered `already-released` and stores nothing. When somebody else was first it is
   decided anew, up to four times, and is 409 `conflict` then. One with half of a surrogate pair counts as no
   body.

Of a run:

1. It adds a job for up to 500 unfinished payouts of its operator's account, 100 unless asked, with a piece of
   work for each. The workers ask Stripe. A limit out of range is held within it, and one that is no whole
   number is 500, as in the TypeScript.
2. There is no key to send with it. One that is sent twice is two jobs, each of which looks at the payouts once.
3. The job, its first event and its pieces of work are stored together or not at all.

Of a change to a policy:

1. A `POST` makes a document, and a `PUT` changes one whole: what the body leaves out is not kept from
   before. Days that are left out are 0 and amounts `0.00`. It holds from now where the body does not say
   from when, and is in force unless `status` is `inactive`.
2. The value is checked before it is stored, and stored as it was asked for: days as numbers and amounts as
   the text that was given. A currency is not asked for; it is always `usd`.
3. No two documents of one policy may be in force at one time, which the table is asked. One is put in force, or
   changed while it is, only while every other document of its policy is still as the table shows it.
4. A document is changed by the route of its own policy. Any other id is refused like one that does not
   exist, but for the document of the staging proof credit, which has a refusal of its own.
5. There is no key to send with a change, so one that is sent twice is stored twice. When another writer was
   first, nothing is stored.
6. Every refusal is 400 `validation_failed` with its reason. A body that is no JSON is 500, as in the
   TypeScript, and so is one with half of a surrogate pair or with a number no double holds. A connection or
   a commit that was lost is 500, where the TypeScript answers 400.

Of a change to a wallet:

1. The id of an adjustment is made from who asks, for what, and the `Idempotency-Key` where there is one.
   So the same request again is the same adjustment and is answered 201 with how it stands now. Its ledger
   entry has an id made from that one, and no wallet takes two entries of one id.
2. Who approves is who is signed in, never who asked for it and never somebody who belongs to the account. A
   body that names an approver is 400 `approver_not_accepted`, for a request and a reversal too.
3. An amount at or over the threshold of its direction, a debit that leaves the account owing money, and
   every reversal need two people, each with a request of their own. After the first the adjustment is still
   `requested`, names them, and no money moved. The same person again changes nothing.
4. The last approval is stored in one transaction with the opening of a wallet nobody opened, the ledger
   entry, that the adjustment was posted, and the end of the one it reverses. So nothing is left halfway.
   One that is approved and not posted, as an earlier release could leave it, is posted by the next approval.
5. A reversal is an adjustment of its own the other way, with an id made from the first, and this only asks
   for it. Asked for again it is the one that waits, or the next one where the last was rejected.
6. Every append names the version that was read. Whoever was overtaken reads and decides again, five times,
   and is then answered 409 with nothing stored.
7. The limits (429 `wallet_adjustment_limit_exceeded`), the halt (503 `wallet_adjustments_halted`) and the
   balance that was seen are for what is new. They do not stop a request that was made before or a rejection.
   What an account and an operator used is counted from the events, in the transaction that stores the
   request, and requests of the same account or operator take turns.
8. On an account the operator belongs to, a request and a reversal are 409 `self_benefiting_blocked`, and an
   approval or a rejection 409 `approver_account_blocked`. The halt answers first, and so does a request that was
   made before. Whoever asked for an adjustment is refused its rejection as such.
9. A refusal of what was asked is 400, and of what cannot be done now 409, both with the reason. A body that
   is no JSON is read as an empty one, and so is one with half of a surrogate pair, which the TypeScript
   takes. A database that fails is 500, where the TypeScript answers 409 with the words of the error; only
   a zero in a text is 409 here as well.

### What Stripe reports

Stripe tells of a payout that arrived or failed, and that something about a payout account changed. The host
takes that in only with a key for Stripe and with the secret of the endpoint, `STRIPE_CONNECT_WEBHOOK_SECRET`.
Without either it leaves every report to the TypeScript API, which may know the secret by another name.

1. A report counts only when it is signed with the secret, or with one of those before it, within 5 minutes of
   now. Otherwise it is 400 `provider_webhook_signature_invalid` with the reason, and nothing is looked at.
2. Stripe sends a report again until it is answered with 200. What will never be taken in, such as another kind of
   event, is 200 with `ignored`. What cannot be done now is 400 `provider_webhook_handler_failure`, for a payout
   nobody knows and a failing database alike, and for JSON this host cannot hold, such as half of a surrogate pair.
   No answer and no log has Stripe's words.
3. An event that was taken in is remembered by its id once all of it is stored. One that comes again before that
   is taken in again. For a payout that adds only what is still missing.
4. The payout is found by Stripe's name for it, on its page or in what was asked of Stripe, or by the name that
   Chase Sets gave it. Its amount, currency and names have to be those on record. Where they are not, and where a
   payout that failed here is reported paid, a person is asked to look at it, once for each reason, and no
   money moves.
5. A failure is stored with the month that counts the payout, in one transaction. Then the transfer comes back
   to the platform, and only then does the wallet get back what the payout cost, once. Before the transfer comes
   back it is known that the wallet would take the credit.
6. The return is on record before Stripe is asked for it, under one key for good, so that an answer that was lost
   does not return it twice. When Stripe does not return it, or while a worker may still be sending the payout,
   the report is taken in and the wallet waits. The next report or the scheduled check finishes it.
7. Of an account Stripe tells by `account.updated` and `account.external_account.created`, `.updated` and `.deleted`,
   whichever of its interfaces the account is kept with. The second interface has two names of its own beside them. A
   report on a bank account or card names the account only in `account`.
8. Of an account Stripe is asked twice. The first answer only tells whose it is: the seller's who has it on record,
   unless Stripe names somebody else as its owner. Then nothing is stored and the report is not wanted again. How
   the account is comes from the second, which is asked for and stored as for a refresh. Reports come in any order,
   so nothing else that a report says of an account is used, nor when it was sent.
9. Every append names the version that was read. Whoever was overtaken reads and decides again, five times.

Payouts that go somewhere else than the seller's own events say are stored in one transaction with a notice to the
seller, by email where there is an address and on the site. Whoever sees it first sends it: a report, a
preview or a payout that is asked for.

## What Checkout asks

Whether anything is held against the seller of a Sell List, for an account or the name of a guest's list:
`for_checkout.rs`. Nothing that is known of an account holds a sale up yet, so the answer is `clear` with the revision
of what is known. Where that cannot be read it is `not-clear`, and the log says why. Checkout asks here even where the
environment does not name `settlement`. It needs `SELECT` on `settlement_account_risk_sources`.

## Proof

`deployables/platform-api/__tests__/native-settlement-parity.test.ts` sends the same requests to
the TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. `native-settlement-stripe-parity.test.ts` does the same
for what asks Stripe, with a stand-in for it on each side, and compares every request the two send: its order, method,
path, body and headers, but for those in which a client tells of itself, of its connection and of its trace.
`native-settlement-webhook-parity.test.ts` signs what Stripe would report, sends it to both, and compares
everything that is stored as well. `native-settlement-setup-parity.test.ts` sets payout accounts up on both, by
each of Stripe's two interfaces for accounts. `native-settlement-payout-request-parity.test.ts` asks both for
payouts while Stripe answers, refuses, fails or says nothing, while somebody else has the payout, and while the host is
killed at each thing it stores. `native-settlement-funding-reviews-parity.test.ts` ends refunds of added money that wait
for a person, and compares what Payments and the wallets have stored. They are run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
