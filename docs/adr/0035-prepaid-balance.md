# ADR 0035: Prepaid Balance

## Status

Accepted for
[#7813 Hold funded money as a Prepaid Balance spent before available balance with dispute fees passed through](https://github.com/chase-sets/chase-sets/issues/7813),
under the decision in
[#7807 Decision: choose the Prepaid Balance semantics, fee rule, spend order, withdrawal rule, and limits](https://github.com/chase-sets/chase-sets/issues/7807)
and the epic
[#7817 Epic: Fund the wallet by card, spend it, and take it back out](https://github.com/chase-sets/chase-sets/issues/7817).
It records what the code does. It opens nothing in production: creating a Wallet Funding Payment
stays behind the Payments gates that existed before this change, and Settlement writes no prepaid
event until its own setting is turned on (see [Turning it on](#turning-it-on)).

## Context

A seller pays for channel order labels from their Wallet. A seller who sells only on another
channel has no sale proceeds here, so the Wallet is empty and no label can be bought. Payments can
charge a card for a Wallet Funding Payment, but until now Settlement had nowhere to hold that
money.

Money added by card is not earnings. It must be spendable on the platform, returnable to the card
it came from, and never payable to a bank. [ADR 0020](./0020-wallet-adjustment-authority-and-balance-types.md)
already requires that such value never be summed into available balance.

## Decision

### One authority

The Wallet event stream (`settlement.wallet-<accountId>`) is the only authority for Prepaid
Balance. Every rule below is decided by the Wallet aggregate from its own events, under the same
compare-and-set append that grants Spend Holds. The read model shows the result and decides
nothing. No second stream, table or lock holds prepaid money.

### Lots

Each captured Wallet Funding Payment becomes one **Prepaid Lot**, keyed by its funding ID. The lot
is credited with the requested amount. The Wallet Funding Fee was charged on top of that amount
and is never credited. A capture delivered again credits nothing.

What is left of a lot is its requested amount less what was spent from it, refunded to the card
and clawed back. Prepaid Balance is the sum of what is left of every lot. Amounts are decimal
strings with two fractional digits and all arithmetic is in whole cents
([ADR 0034](./0034-money-representation-and-arithmetic.md)).

### Spend order

A wallet spend uses Prepaid Balance first, oldest lot first, and available balance only for the
rest. A wallet spend is a Spend Hold, the `platform-purchase` debit a Payment's capture posts for
applied balance credit, a channel label charge, and the postage of a label bought for a
marketplace order. The hold records which lots it reserved, and the debit takes exactly those. A
capture larger than its hold takes the part above the hold from unreserved prepaid money before
available balance.

Every other debit (a payout, a refund debit, a fee, an adjustment, a clawback of sale proceeds)
uses available balance only. Prepaid Balance is therefore never paid out and never offsets a
payout request. Money the account owes (a negative available balance) comes off what a new
purchase may hold, but stays a debt of available balance.

When a spend is returned (a voided or refunded label), what it took from each lot goes back to that
lot, and the rest to available balance. Across several partial returns a spend gives back no more prepaid
money than it took.

### Refund to the card

Payments asks Settlement before it refunds added funds, through the `prepaidRefundAuthority` port.

1. `reserve` sets the exact amount aside in the named lot as a **Refund Reservation**, or refuses.
   It never takes from another lot or from available balance. A repeat with the same facts answers
   with the same reservation, also after that reservation was committed: the port has no other
   answer for a granted refund, and the provider's idempotency key keeps the repeat from paying
   twice. A repeat with another amount is refused.
2. `commit` turns the reservation of a refund the processor paid into one debit of that lot. The
   `payments.wallet-funding-refunded` fact drives the same command, so either may arrive first and
   both may repeat.
3. `release` ends the reservation of a refund that did not happen. That is known in two ways
   only: the processor made the refund and then says it failed or was cancelled before it was
   paid, or the processor refused to make it and its complete list of the payment's refunds holds
   none for it. A timeout, an outage, a rate limit, an access fault or a missing payment is none
   of these, and keeps the reservation.
4. `credit` returns to its lot, once, the money of a committed refund that the processor then
   failed or cancelled. The `payments.wallet-funding-refund-failed` fact drives the same command.
   Payments publishes that fact after the refund's own fact, so the commit is decided first. The
   credit needs the committed reservation and the same processor refund the commit named. The
   card fee was never part of the lot and is not returned.

A reservation ends only by commit or release, never on a timer, and neither ending is undone. The
credit is the one step that can follow a commit, and nothing follows it: the refund is over, and
sending that money to the card again takes a new refund. A paid refund that matches no exact open
reservation debits nothing, a failed refund that matches no exact committed reservation credits
nothing, and each is recorded on the Wallet as a **Refund Exception** for an operator.

A Spend Hold and a Refund Reservation draw on the same unreserved money in the same commit
boundary, so no cent is given to both, whichever is asked for first.

Money the account owes comes off what can go back to the card, the same way it comes off what a
purchase can use. When available balance is negative, or holds reserve more of it than it has,
that shortfall of prepaid money stays in the Wallet to cover the debt, and a refund is granted only
from the rest. An account that owes 4.00 and holds 10.00 of added money can have 6.00 back on its
card. A request above that is refused whole (`insufficient-unspent`), never granted in part.

### Lost card disputes

When the processor reports a Wallet Funding Payment's dispute as lost, Settlement takes back the
disputed amount: from what is left of that lot, then from other lots' unreserved money, then from
available balance, which may go below zero. This is the **Prepaid Clawback**. The processor's
dispute fee is passed through as a separate `fee` debit of available balance.

A dispute on a lot nothing was spent from therefore leaves available balance below zero by the
Wallet Funding Fee plus the processor's dispute fee: the lot covers only the requested amount, the
card was charged that amount plus the fee, and the bank takes back all of it. For 25.00 added with
a 0.89 fee and a 15.00 dispute fee, the lot gives 25.00 and available balance ends 15.89 lower.
The ruling in the decision above makes the account bear both fees.

Money that a Spend Hold or a Refund Reservation set aside before the dispute was recorded is not
taken from under it. The lot is closed to new spending and refunds, and the clawback is applied in
the commit that ends the last such hold or reservation. A lot that lost a dispute is never
refundable to the card afterwards. An opened or won dispute moves no money.

### Reads

The Wallet read model carries `prepaid_balance_amount` beside the available and pending balances,
and each ledger row carries the part of its amount that moved Prepaid Balance. Movements that
touch only Prepaid Balance appear as rows with funds status `prepaid` and kind `wallet-funding`,
`wallet-funding-refund`, `wallet-funding-refund-failure` or `wallet-funding-clawback`. A refund
that failed after it was paid keeps its reservation row as committed; the money coming back is
its own credit row. The account status read and the MCP wallet
read expose the prepaid amount additively. Liability reconciliation counts Prepaid Balance as
money the platform owes.

The account's wallet read and its account status also carry `spendable_balance_amount`: the one
amount a purchase can use. For a Wallet without prepaid money it is the available balance, as
before. For one with prepaid money the Wallet stream answers it: unreserved prepaid money plus
available balance, less what holds reserve and less money owed, never below zero. Pages offer that
amount as one balance and never add balances up themselves. The Money page shows Prepaid Balance
as its own line, only for an account that has some.

An operator with `payouts.reconcile` reads two things. `GET /wallet/prepaid/attention` lists,
across accounts, Refund Reservations that have not ended, Refund Exceptions and lost disputes not
yet taken back, from the `settlement_wallet_prepaid_items` read model, with the number of kept
Wallet Funding facts and the ones held for an operator (below). `GET /wallet/prepaid/accounts/{accountId}` reads one account's
lots, reservations, disputes and exceptions from its Wallet stream. The read model is rebuilt
from the stream and decides nothing.

The same read adds, under `wallet_funding_refund_attention`, the Wallet Funding Refunds that wait
for a person in Payments: reports on record that contradict a refund's outcome, and refused
creations held beside other refunds of the payment, with those refunds' ids, amounts, currencies
and statuses. Payments owns them and the composition root binds the read; on a host without
Payments, or when that read fails, the section is null, a status member says why, and Settlement's
own items are still returned. Two operator actions go through Settlement to Payments: a recheck has
a held refused creation's list read again, by the same rules as the scheduled pass, and an
acknowledgement records who took a recorded matter on, when and why. Neither chooses an outcome
or moves money.

Before Settlement credits a failed refund from its fact alone, it asks Payments whether a report
that the refund was paid stands against the failure. With such a report on record the fact is
held with the reason `refund-failure-contradicted`. While the report is unchecked, or Payments
cannot be asked, the fact waits with the account's later facts behind it. Payments applies the
same rule before it asks for a release or a credit itself.

## Turning it on

One setting, `SETTLEMENT_PREPAID_BALANCE_ENABLED`, allows Settlement to write prepaid events. It
is off unless set to exactly `true`, and no environment sets it. It exists so that this change can
be deployed before anything writes an event that an older worker, or a native runner without the
mirror, does not know.

Before it is turned on in an environment:

- Order refunds that return balance credit to the buyer's Wallet are released there, so that money
  spent from Prepaid Balance and then refunded goes back to the lots it came from.
- Every native runner that reads the Wallet stream or mirrors the changed SQL has its mirror
  deployed there, on staging and on production.
- Payments' funding gate for that environment is opened in the same deployment as this setting,
  not before it, and the API and the worker get the setting together.

While it is off:

- The refund authority answers `reserve` as refused (`unavailable`), which is what Payments' unbound
  default answers, and refuses `commit` and `release` without touching a Wallet.
- The Wallet Funding projection writes no event. Each captured, refunded or lost-dispute fact it
  receives is kept, in arrival order, in `settlement_wallet_funding_kept_facts`, and the projection
  moves on, so its group stays converged. The staging proof funding is kept this way at first
  deploy and is not turned into prepaid events.
- Spending is unchanged: with no lots, a spend takes nothing from Prepaid Balance and its events
  have the same shape as before.

The setting changes with a deployment, which restarts the workers. Kept facts are then applied in
three places. Each is bounded, and each is safe to repeat and to run on two workers at once,
because every command a kept fact drives is the same idempotent command a live fact drives.

- A worker that starts with the setting on applies the kept facts of up to 500 accounts.
- Settlement's payout reconciliation job applies the kept facts of up to 100 accounts at the start
  of each run (every five minutes unless configured otherwise). A kept funding is therefore
  credited within one run of the setting being on, without waiting for a later fact or a restart.
- A fact that arrives applies its own account's kept facts first, then itself, then the kept facts
  of up to 25 other accounts.

An account's kept facts are applied in the order they arrived. A funding is credited before its
refund is committed or its lost dispute is taken back, so a Wallet never shows money that has
already left. A lost dispute applied before its funding stays pending and is taken back when the
funding is credited. A kept fact that cannot be applied stays kept with that account's later
facts, so one account's order is never broken, and other accounts go on.

An account whose oldest kept fact could not be applied is tried again after a wait: one minute
after the first failure, twice as long after each further one, and never longer than an hour. It
is tried for as long as the fact is kept. Each pass takes accounts that have not failed first,
oldest first, and then accounts whose wait is over, so accounts that keep failing cannot fill a
pass and hold others back. A fact that arrives for an account in this state is kept behind the
failing one and its own stream goes on; it is applied, in order, when the account's facts apply
again. A fact that fails with nothing kept before it fails in the projection as any event does.

One case cannot be made exact by order and is refused instead. Payments reports a paid refund only
for a reservation Settlement granted, and Settlement grants one only against a credited lot. A paid
refund of a funding that still waits to be credited is therefore a refund nothing here authorized,
and crediting that funding in full would show money that has gone back to the card. That funding
is not credited. Its kept facts, and any later fact about it, are held with the reason
`refund-without-reservation`. A held fact is never applied automatically and the account's other
fundings still apply. The operator read lists held facts; an operator works out what the account is
owed from Payments' record of the funding and settles it with a balance correction.

The operator read shows how many facts are still kept, how many of those are held, and which keep
failing, with how often each has failed and when it is tried next. The catch-up is done when the
kept and held numbers are equal.

A refund made at the card processor outside Payments produces no refunded fact, whether the setting
is on or off. Payments shows it to operators beside any refund creation the processor refuses for
that payment, and keeps that creation's reservation while the other refund is live: its money went
to the card and was never taken off the lot. No command records a correction against a lot yet, so
such a creation stays held until one exists or the processor fails the other refund.

### Turning it off again

Turning the setting off after it has been on hides nothing and takes nothing back.

- Existing lots stay on the Wallet. The wallet read, the Money page, the amount a purchase can use
  and the liability total still include them.
- Spending still takes Prepaid Balance first, a spend hold still reserves it, and a refunded label
  still returns to the lots it came from. These are fields on events that are written either way.
- A lost dispute recorded before the switch is still taken back when the hold that delayed it ends.
  That is the only prepaid event written while the setting is off, and only in an environment
  where prepaid events already exist.
- Nothing new starts. A captured funding, a paid refund or a lost dispute that arrives is kept and
  applied in order when the setting is on again. A lot whose lost dispute is kept can still be
  spent until then; what was spent is then taken from the account's other added funds or owed from
  available balance, as for any lost dispute.
- A refund `reserve` is refused as `unavailable`, and `commit` and `release` are refused. A Refund
  Reservation that was active at the switch stays set aside: still part of the balance shown, not
  spendable, until the setting is on again and its refund is finished.
- Payments does not read this setting. A funding it captures while the setting is off has charged
  the card and is kept, so the Wallet does not show it until the setting is on again. Stop Payments
  from taking new fundings before leaving this setting off for longer than a deployment.

### Rolling back

This release is the first that can read prepaid events, and it ships with the setting off. The
setting is turned on by a later deployment, so the readers are in place one release before any
prepaid event can exist.

- Before the setting has ever been on in an environment, rolling back past this release is clean.
  The new columns, tables and projection checkpoint stay and are ignored.
- Once the setting has been on and a Wallet has a prepaid event, an image older than this release
  cannot load that Wallet. Rollback then stops at this release. Turning the setting off does not
  change that, because events already written stay in the stream.
- The same holds for native runners: once a prepaid event exists, a group that reads the Wallet
  stream natively cannot go back to a runner older than its mirror.

## Compatibility

A Wallet with no prepaid events decides and replays exactly as before: its events, ledger entries
and balances have the same shapes and figures. The new fields appear on an event only when prepaid
money moved. Existing rows default the new columns to zero.

## Consequences

- A label or checkout credit can be paid from added funds by an account with no sales.
- An account with a negative available balance can neither spend nor take back to its card the
  added funds that cover what it owes.
- Native runners that fold the Wallet stream or mirror the changed SQL must be updated before the
  setting is turned on anywhere they run.
- A refund asked for while the setting was off was refused before anything was reserved or sent to
  the card processor, and that answer is final for that refund ID. Whoever called
  `POST /account/wallet-fundings/{id}/refunds` meets it: the seller's client today, the Money page
  later. They ask again with a new refund ID once the setting is on and the funding is credited.
  No operator action is needed.
- The Money page does not offer adding funds yet; that is
  [#9569 Add funds and withdraw by attempted card refund on the Money page, with the fee shown and reachable from checkout](https://github.com/chase-sets/chase-sets/issues/9569).
