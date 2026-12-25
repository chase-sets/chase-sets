# ADR 0035: Prepaid Balance

## Status

Accepted for [#7813](https://github.com/chase-sets/chase-sets/issues/7813), under the decision in
[#7807](https://github.com/chase-sets/chase-sets/issues/7807) and the epic
[#7817](https://github.com/chase-sets/chase-sets/issues/7817). It records what the code does. It
opens nothing in production: creating a Wallet Funding Payment stays behind the Payments gates
that existed before this change.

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
applied balance credit, and a channel label charge. The hold records which lots it reserved, and
the debit takes exactly those.

Every other debit (a payout, a refund debit, a fee, an adjustment, a clawback of sale proceeds)
uses available balance only. Prepaid Balance is therefore never paid out and never offsets a
payout request. Money the account owes (a negative available balance) comes off what a new
purchase may hold, but stays a debt of available balance.

When a spend is returned (a voided label), what it took from each lot goes back to that lot, and
the rest to available balance. Across several partial returns a spend gives back no more prepaid
money than it took.

### Refund to the card

Payments asks Settlement before it refunds added funds, through the `prepaidRefundAuthority` port.

1. `reserve` sets the exact amount aside in the named lot as a **Refund Reservation**, or refuses.
   It never takes from another lot or from available balance. A repeat with the same facts answers
   with the same reservation; a repeat with another amount is refused.
2. `commit` turns the reservation of a refund the processor paid into one debit of that lot. The
   `payments.wallet-funding-refunded` fact drives the same command, so either may arrive first and
   both may repeat.
3. `release` ends the reservation of a refund the processor says failed or was cancelled.

A reservation ends only one of those two ways, never on a timer, and neither ending is undone. A
paid refund that matches no exact open reservation debits nothing and is recorded on the Wallet as
a **Refund Exception** for an operator.

A Spend Hold and a Refund Reservation draw on the same unreserved money in the same commit
boundary, so no cent is given to both, whichever is asked for first.

### Lost card disputes

When the processor reports a Wallet Funding Payment's dispute as lost, Settlement takes back the
disputed amount: from what is left of that lot, then from other lots' unreserved money, then from
available balance, which may go below zero. This is the **Prepaid Clawback**. The processor's
dispute fee is passed through as a separate `fee` debit of available balance.

Money that a Spend Hold or a Refund Reservation set aside before the dispute was recorded is not
taken from under it. The lot is closed to new spending and refunds, and the clawback is applied in
the commit that ends the last such hold or reservation. A lot that lost a dispute is never
refundable to the card afterwards. An opened or won dispute moves no money.

### Reads

The Wallet read model carries `prepaid_balance_amount` beside the available and pending balances,
and each ledger row carries the part of its amount that moved Prepaid Balance. Movements that
touch only Prepaid Balance appear as rows with funds status `prepaid` and kind `wallet-funding`,
`wallet-funding-refund` or `wallet-funding-clawback`. The account status read and the MCP wallet
read expose the prepaid amount additively. Liability reconciliation counts Prepaid Balance as
money the platform owes.

Lots, Refund Reservations, disputes and Refund Exceptions are read from the Wallet stream. There
is no projection of them to drift from it.

## Compatibility

A Wallet with no prepaid events decides and replays exactly as before: its events, ledger entries
and balances have the same shapes and figures. The new fields appear on an event only when prepaid
money moved. Existing rows default the new columns to zero.

## Consequences

- A label or checkout credit can be paid from added funds by an account with no sales.
- An account with a negative available balance cannot spend added funds past what it owes, but can
  still ask for the unspent added funds back on the card.
- Native runners that fold the Wallet stream or mirror the changed SQL must be updated before a
  Wallet with prepaid events is handled natively.
- The Money page does not offer adding funds yet; that is
  [#9569](https://github.com/chase-sets/chase-sets/issues/9569).
