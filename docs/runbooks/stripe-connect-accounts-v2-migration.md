# Stripe Connect Accounts v2

How connected payout accounts run on Stripe's Accounts v2, what still has to be set up for it, and how to move an environment to it. The switch is described in [ADR 0014](../adr/0014-stripe-connect-accounts-api-boundary.md). The earlier handoff is [#3203 Capture v1 compatibility proof and Accounts v2 migration handoff](https://github.com/chase-sets/chase-sets/issues/3203).

## Where each environment stands

`STRIPE_CONNECT_ACCOUNTS_API` chooses `v1` or `v2` for the whole process, in the API and in the worker. Unset means `v2`. The workflows take it from the GitHub variable of the same name in the environment.

| Environment | Setting on 2027-01-02 |
| --- | --- |
| Production | `v2`. No connected account exists yet. |
| Staging | `v1`, from the time of the compatibility proof. It moves to `v2` with the steps below. |
| Preview | `v2` unless the variable says otherwise. |

Production does not go back to `v1`. Stripe recommends Accounts v2 for Connect, and its documentation names no approval to ask for first. Only the Stripe Dashboard shows whether the platform profile is complete and whether the platform has accepted liability for losses and for collecting requirements. Creating the first live account proves both. In test mode the whole way was walked on 2027-01-02: create an account, open payout setup, add a bank account, have payouts turn active, change the bank account, close the account.

## What differs

| Operation | `v1` | `v2` |
| --- | --- | --- |
| Create an account | `POST /v1/accounts` | `POST /v2/core/accounts` |
| Read an account | `GET /v1/accounts/:id` | `GET /v2/core/accounts/:id` |
| Read its bank accounts | in the same answer | `GET /v1/accounts/:id/external_accounts` |
| Change the contact email | `POST /v1/accounts/:id` | `POST /v2/core/accounts/:id` |
| Events | the v1 account events | the v1 account events and the v2 ones |

Everything else uses the same v1 requests for both: payout schedule, Account Sessions, Account Links, platform balance, transfers, payouts, and the list that finds an account that was made but never recorded.

The list is read up to five pages of 100, and no further than the default for US dollars, the currency of payouts. If Stripe gives no readable list, or leaves out something that tells one bank account or card from another, the whole reading fails and nothing is recorded. It is never taken for an account without a payout destination. An account whose payouts Stripe calls active, but whose list names no bank account or card, counts as missing one and is not paid. Neither is a closed account. A seller with more than 500 entries and no default for US dollars among them can't be read at all.

A destination counts as changed when its Stripe id, kind, country, currency or last four digits differ. Stripe's own status for it does not count.

## Events

Both kinds of account send these v1 events to the endpoint that listens to connected accounts:

- `account.updated`
- `account.external_account.created`, `account.external_account.updated`, `account.external_account.deleted`
- `payout.paid`, `payout.failed`

With each account event Settlement reads the account at Stripe again, so it notices a changed bank account as soon as the event has arrived and been stored. Then the wait before the next payout starts and the seller gets the notice. A payout request also reads the account before anything is taken from the Wallet, so a change that no event reported yet is caught there. If Stripe can't be read then, the request is refused and can be sent again.

That endpoint is required in every environment with connected accounts and is never removed.

`v2.core.account[requirements].updated` and `v2.core.account.updated` are understood too. Stripe sends them only to a v2 event destination, which has its own signing secret. Our hosts accept the Connect endpoint's secret and its predecessor only, so do not create that destination until they accept a second one. The v1 events above carry the same news meanwhile: the test account above sent a v1 event for each change of its bank accounts and its capabilities, and no v2 event that names a bank account.

An account event for an account that no seller has on record is answered with 400, and Stripe sends it again. That settles by itself when the event overtook the recording of a new account.

## Accounts made through v1

Stripe refuses to read some older v1 accounts through v2, with the code `v1_account_instead_of_v2_account`. In staging this was so for 25 of 60 accounts looked at on 2027-01-02. All 25 were made by 2026-11-16. The 35 made from 2026-11-20 on read the same through both APIs. None of the 60 had finished payout setup.

- There is no choice per account and no fallback to `v1`. After the switch such a seller can't refresh payout setup or ask for a payout.
- Nothing replaces an account by itself. Operations decides about each one.
- Production has none. In staging, use a new test seller.

## Moving an environment to v2

1. Check that one enabled Connect endpoint listens to connected accounts and has the six events above: [Money Operations](./money-operations.md) has the command that only reads.
2. Count the sellers with a recorded account (`settlement_payout_readiness_pages.provider_reference`) and decide about those made through v1.
3. Set the GitHub variable to `v2` in that environment and release. Check the value in the API and in the worker, natively run hosts included.
4. With a new test seller, set up payouts, add a bank account, then change it. The second bank account has to start the wait before the next payout and send the seller the notice.
5. Look at the Connect endpoint's failed deliveries in Stripe.

Going back means setting the variable to `v1` and releasing. Whether payout setup of an account made through v2 works on `v1` has not been tried.

## Left to do

- Accept a second signing secret, then create the v2 event destination.
- Move staging to `v2`.
- When no environment uses `v1` any more, remove its strategy and tests, the setting and its plumbing.
