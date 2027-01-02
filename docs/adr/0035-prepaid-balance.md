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

Money added by card or US bank debit is not earnings. It must be spendable on the platform,
returnable to its source and never paid out as earnings. [ADR 0020](./0020-wallet-adjustment-authority-and-balance-types.md)
already requires that such value never be summed into available balance.

## Decision

### US bank debits

Cards remain the default. Where Payments also allows `bank-account`, Stripe's Payment Element
collects the debit mandate and verifies the account immediately, as for orders. This does not make
the payment immediate. A debit can take up to four business days to clear. Its reservation counts
against the same limits as a card from the start. Even after 30 days an unresolved debit still
counts toward the rolling limit. Processing means authorized, never captured.
Only success credits a lot. The checkout policy for this method charges 0.5% of the gross debit,
rounded up to cents: adding $10 costs $10.06. The fee is not credited or refunded.

The reservation records the method alongside the start time, so the spend wait does not depend
on projection order. Missing starts take the longer new-account wait. The method defaults to card
on older Payments quotes and reservations. No Wallet event or public funding fact changes.
The default bank wait is 72 hours after capture for new accounts and zero for others.

A failed debit leaves a reusable Stripe intent. Payments closes it and releases the reservation
only after confirmed cancellation. An unknown result keeps its room. A return after success is
an uncontestable bank dispute: Stripe's lost determination goes through the same clawback as a
lost card dispute. Existing holds are preserved and available balance can become negative.

For a bank debit, request a refund before 180 days from the start of the payment (the confirmed
quote, not the potentially much later observation of capture). An older request is still tracked
to its outcome. A card has no assumed local deadline; the processor decides. In the accounting
rules below, a refund to the original source is never a payout, even when the source is a bank.

We allow a refund as soon as the debit clears, even during the hold on spending. We accept
the risk that the bank may later return the debit as unauthorized even after we have refunded
it. That can cost Chase Sets the same amount twice. The lost-dispute clawback still applies and
can take the account below zero. The funding limits bound the exposure per account, not the
time the bank has to return a debit. Before enabling bank funding, verify a return after a
refund in Stripe test mode, including both movements of money and the resulting Wallet balance.

### One authority

The Wallet event stream (`settlement.wallet-<accountId>`) is the only authority for Prepaid
Balance. Every rule below is decided by the Wallet aggregate from its own events, under the same
compare-and-set append that grants Spend Holds. The read model shows the result and decides
nothing. No second stream, table or lock holds prepaid money.

### Lots

Each captured Wallet Funding Payment becomes one **Prepaid Lot**, keyed by its funding ID. The lot
is credited with the requested amount. The Wallet Funding Fee was charged on top of that amount
and is never credited. A capture delivered again credits nothing.

What is left of a lot is its requested amount less what was spent from it, refunded to the original payment method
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

### Limits and the wait before new money can be spent

Payments decides how much an account may add, because it owns the payment. Its policy holds
the numbers, and it asks Settlement, through the `prepaidHoldings` port, what is left of each lot.

- An account may hold at most a set amount of added money. A quote and the start of a payment are
  refused (`funding_balance_limit_exceeded`) when what is left of every lot, plus every funding
  started and not yet in the Wallet, plus the new amount, would pass it. The start of a payment
  decides this twice. It first reserves the amount in one short transaction under the account's
  lock, with what the request read of the lots before it. Once that reservation is stored, and
  before the processor is asked for anything, the request reads the lots again and the other started
  fundings after them. Every start looks after its own reservation is stored, so of two that do not
  fit together at least the later one sees both, and two payments at once cannot both pass; when
  they look at the same moment, both may be refused. Money that came back to a lot since the quote
  is counted, and a funding credited between the two reads counts too much and never too little. A
  start that no longer fits is closed as never created, its amount is released, and the person is not
  charged. Each read uses one database connection with no transaction open on another, so Payments
  and Settlement may share a pool.
- What an account holds must be known before it can add money. The transaction waits at most five
  seconds for a lock and five for a statement. The first read of the lots, also for a quote, and the
  whole second look have five seconds each. A read that fails or takes longer is logged and refuses
  the request (`funding_balance_unavailable`).
- A payment is never made for a funding that has ended. The second look requires that the start's own
  reservation is still counted, and the processor is asked only while the claim to create the payment
  is at most a minute old. Reconciliation ends a claimed funding without a payment after a day, so a
  request that stalled for longer finds its claim too old. Both refuse as above.
- Money that comes back to a lot (a refund that failed, a label that was voided) is never refused, so
  it can lift an account above the amount. It then adds nothing until it is below it again.
- An account that is new has lower limits for one payment and for thirty days. Its age counts from
  the first event of its Identity stream. An account whose age is not known is treated as new.
- Money added by a new account waits before it can be spent. The account's age when the payment was
  started decides whether it waits, as it decides the payment's limits, and the wait runs from the
  recorded capture. Payments may record a capture only when it asks the processor, which can be
  later than the capture itself: the wait is then longer than the policy says and never shorter. A
  payment started while the account was new waits even when it is captured after that. A funding
  whose start is not known waits as for a new account. The policy states the wait per payment method.

The Wallet still decides every spend. It asks Payments, through the `prepaidSpendWait` port, when
each of its lots can first be spent, and a new Spend Hold takes nothing from a lot that waits. The
time is an input of that one decision and is not written to the Wallet: no event has a new member,
and an older image loads every Wallet this one writes. A lot the answer does not name waits, so money
credited while a purchase is being decided, and all added money where the port is not bound or
Payments cannot answer, is not spent on a guess. Available balance and active holds work as before
in that time, and a purchase that asks for no wallet balance reads none of this.

Waiting concerns new holds only. Waiting money is the account's: it is part of Prepaid Balance, counts
toward the most it may hold, can go back to its source, and is taken back by a lost dispute like any
other. A hold that is already active is charged as it was placed: what it reserved of each lot and of
available balance pays for the charge. Only the amount above the hold, and a debit whose hold is
missing or has ended, is decided afresh. Such a debit is for something that has already happened (a
charge above its hold, a label charged after its hold expired, the postage of a marketplace label).
It uses prepaid money that can be spent, then available balance no other hold reserves, and only then
waiting money, because refusing it would leave the account owing while it has the money.

When a spend is returned (a voided or refunded label), what it took from each lot goes back to that
lot, and the rest to available balance. Across several partial returns a spend gives back no more prepaid
money than it took.

### Refund to the original payment method

Payments asks Settlement before it refunds added funds, through the `prepaidRefundAuthority` port.

1. `reserve` sets the exact amount aside in the named lot as a **Refund Reservation**, or refuses.
   It never takes from another lot or from available balance. A repeat with the same facts answers
   with the same reservation, also after that reservation was committed: the port has no other
   answer for a granted refund. The repeat does not pay twice, because Payments sends a refund to
   the processor only in the step that claims its submission, and a refund is claimed once;
   later passes look the refund up and never send it again. A repeat with another amount is
   refused.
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
   processing fee was never part of the lot and is not returned.

A reservation ends only by commit or release, never on a timer, and neither ending is undone. The
credit is the one step that can follow a commit, and nothing follows it: the refund is over, and
sending that money to the same account again takes a new refund. A paid refund that matches no exact open
reservation debits nothing, a failed refund that matches no exact committed reservation credits
nothing, and each is recorded on the Wallet as a **Refund Exception** for an operator.

A Spend Hold and a Refund Reservation draw on the same unreserved money in the same commit
boundary, so no cent is given to both, whichever is asked for first.

Money the account owes comes off what can go back to the person, the same way it comes off what a
purchase can use. When available balance is negative, or holds reserve more of it than it has,
that shortfall of prepaid money stays in the Wallet to cover the debt, and a refund is granted only
from the rest. An account that owes 4.00 and holds 10.00 of added money can have 6.00 back on its
original payment method. A request above that is refused whole (`insufficient-unspent`), never granted in part.

### Lost disputes

When the processor reports a Wallet Funding Payment's dispute as lost, Settlement takes back the
disputed amount: from what is left of that lot, then from other lots' unreserved money, then from
available balance, which may go below zero. This is the **Prepaid Clawback**. The processor's
dispute fee is passed through as a separate `fee` debit of available balance.

A dispute on a lot nothing was spent from therefore leaves available balance below zero by the
Wallet Funding Fee plus the processor's dispute fee: the lot covers only the requested amount, the
person was charged that amount plus the fee, and the bank takes back all of it. For 25.00 added with
a 0.89 fee and a 15.00 dispute fee, the lot gives 25.00 and available balance ends 15.89 lower.
The ruling in the decision above makes the account bear both fees.

Money that a Spend Hold or a Refund Reservation set aside before the dispute was recorded is not
taken from under it. The lot is closed to new spending and refunds, and the clawback is applied in
the commit that ends the last such hold or reservation. A lot that lost a dispute is never
refundable afterwards. An opened or won dispute moves no money.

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
available balance, less what holds reserve and less money owed, never below zero. Added money that
still waits is left out of it. For a Wallet with prepaid money both reads also carry
`prepaid_waiting_amount` and `prepaid_waiting`, with what of each funding waits and when it can be
spent: an empty list says that nothing waits, and an answer without the list says nothing about it.
Pages offer the spendable amount as one balance and never add balances up themselves. The Money page shows Prepaid Balance
as its own line, only for an account that has some.

An operator with `payouts.reconcile` reads two things. `GET /wallet/prepaid/attention` lists,
across accounts, Refund Reservations that have not ended, Refund Exceptions and lost disputes not
yet taken back, from the `settlement_wallet_prepaid_items` read model, with the number of kept
Wallet Funding facts, the ones held for an operator, the ones that keep failing, and every operator
action on a kept fact (below). Each list is read a page at a time: `limit` sizes all four, and
`offset`, `held_offset`, `failing_offset` and `actions_offset` page them.
`GET /wallet/prepaid/accounts/{accountId}` reads one account's lots, reservations, disputes and
exceptions from its Wallet stream. The read model is rebuilt from the stream and decides nothing.

The attention read and the two operator actions on kept facts (below) are also MCP tools, for an
agent operator: `settlement.list-prepaid-attention`, `settlement.set-aside-kept-funding-fact` and
`settlement.return-kept-funding-facts`. Each needs `payouts.reconcile`, calls the same service as
its route and answers with the same body. There is no admin page for them.

The same read adds, under `wallet_funding_refund_attention`, the Wallet Funding Refunds that wait
for a person in Payments: reports on record that contradict a refund's outcome, and refused
creations held beside other refunds of the payment, with those refunds' ids, amounts, currencies
and statuses. Payments owns them and the composition root binds the read; on a host without
Payments, or when that read fails, the section is null, a status member says why, and Settlement's
own items are still returned. Three operator actions go through Settlement to Payments: a recheck
has a held refused creation's list read again, by the same rules as the scheduled pass; an
acknowledgement records who took a recorded matter on, when and why; and a settlement takes refunds
made outside Payments off the lot and ends the refused refund they hold. Only the last moves money.
This section and these actions are on the API only: the MCP attention read answers with
Settlement's own members.

Before Settlement credits a failed refund from its fact alone, it asks Payments whether a report
that the refund was paid stands against the failure. With such a report on record the fact is
held with the reason `refund-failure-contradicted`. While the report is unchecked, or Payments
cannot be asked, the fact waits with the account's later facts behind it. Payments applies the
same rule before it asks for a release or a credit itself.

## Turning it on

One setting, `SETTLEMENT_PREPAID_BALANCE_ENABLED`, allows Settlement to write prepaid events. It
is off unless set to exactly `true`. Staging sets it, for the API and the worker together
([Prepaid Balance in staging](../runbooks/money-operations.md#prepaid-balance-in-staging)); production
says `false` from one list for both, and previews do not name it. It exists so that this change can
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

- A worker that starts with the setting on applies the kept facts of up to 500 accounts. It does
  not wait for that before it starts its other work.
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
is tried for as long as the fact is kept and not set aside. Each pass takes accounts that have not
failed first, oldest first, and then accounts whose wait is over, so accounts that keep failing
cannot fill a pass and hold others back. A fact that arrives for an account in this state is kept behind the
failing one and its own stream goes on; it is applied, in order, when the account's facts apply
again. A fact that fails with nothing kept before it fails in the projection as any event does.

Facts are ordered per account, not per funding, so a fact that cannot be applied also delays the
account's other fundings: they are charged and not yet shown. When such a fact can
never be applied, an operator with `payouts.reconcile` sets it aside with
`POST /wallet/prepaid/kept-facts/{eventId}/set-aside`. Only a waiting fact that has failed three
times in a row can be set aside, so one that failed once and would have applied on the next try
cannot. With the waits above the third failure is at least three minutes after the first, and
about ten when only the five-minute job tries the account. It is its account's oldest
waiting fact, unless another funding's facts were returned in front of it. It is then held with
the reason `set-aside-by-operator`, later facts of the same funding are held with it, and the
account's other fundings apply on the next pass. Setting aside moves no money. The operator either
settles that funding by hand, as for any held fact, or, once the cause is gone, puts the funding's
facts back with `POST /wallet/prepaid/kept-facts/{eventId}/return`: they wait again in the order
they arrived, with no wait left from earlier failures. A fact held for `refund-without-reservation`
(below) or for `refund-failure-contradicted` (above) cannot be returned. A fact held for the latter
holds only itself: its funding's other facts still apply, and it cannot be set aside.

Both actions need a reason, of at most 500 characters. Who acted, when and why is written to
`settlement_wallet_funding_kept_fact_actions` in the statement that changes the kept fact, so
neither exists without the other. That table is never changed or deleted from: the record stays
after the facts have been returned, and after they have been applied and their kept rows deleted.
The attention read lists it newest first, and shows on every fact held this way who set its funding
aside and why.

A fact is never answered as set aside when it was applied. A pass marks a kept fact as being
applied before it sends the wallet command, for two minutes, and the statement that sets a fact
aside changes nothing inside that time (`being-applied`, with the time to ask again). The service
also reads the Wallet first and refuses when it already shows the fact (`already-applied`), which
covers a pass that stopped between the wallet command and removing the row. A pass that begins
after the set-aside finds the fact held and does not apply it. What is left is a pass that takes
longer than two minutes over one fact: if it then applies a fact that was set aside meanwhile, it
records `applied` beside the operator's action when it removes the row. The operator therefore
reads the attention list again after setting a fact aside and settles by hand only a fact still
listed as held.

Setting a fact aside is a choice about who carries the money in the meantime. It depends on the
fact:

- A captured funding: the person was charged and the Wallet shows nothing. The account is owed the
  requested amount until the funding is returned and credited, or settled by hand.
- A lost dispute: the processor has already taken the disputed amount and its fee from the
  platform, and the Wallet does not know. The funding's lot stays in the Wallet and can be spent,
  and a refund of it to the original payment method can still be reserved, and the dispute fee is not charged. The
  platform is exposed for the disputed amount plus the dispute fee for as long as the fact is set
  aside. Returning it takes the whole amount back as any lost dispute does, from that lot, then
  other lots, then available balance, which may go below zero and is then recovered as any Negative
  Balance is.
- A paid refund: the money has gone back to the original payment method. Its Refund Reservation stays active, so that
  part of the lot cannot be spent or refunded a second time, but the Wallet's Prepaid Balance and
  the liability total still include it until the refund is committed. Nothing more can leave, and
  both figures are too high by the refund amount.
- A failed refund: the money did not reach the original payment method and is not back in the Prepaid Balance. The
  account is owed the refund amount until the fact is returned and credited. A returned fact is
  still checked with Payments before any credit.

The same was true while the fact kept failing, so setting it aside does not create the exposure. It
makes it the operator's to end: return the fact as soon as the cause is gone, or settle it by hand
without delay with a debit Wallet Adjustment for what the fact would have taken, and then never
return that funding's facts, because returning them would take the money a second time.

A returned funding keeps its place among the account's kept facts, but fundings applied in the
meantime already have their lots, so its lot is added after theirs and is spent later than its
capture time suggests. Totals are not affected.

One case cannot be made exact by order and is refused instead. Payments reports a paid refund only
for a reservation Settlement granted, and Settlement grants one only against a credited lot. A paid
refund of a funding that still waits to be credited is therefore a refund nothing here authorized,
and crediting that funding in full would show money that has gone back to the original payment method. That funding
is not credited. Its kept facts, and any later fact about it, are held with the reason
`refund-without-reservation`. A held fact is never applied automatically and the account's other
fundings still apply. The operator read lists held facts; an operator works out what the account is
owed from Payments' record of the funding and settles it with a balance correction.

The operator read shows how many facts are still kept, how many of those are held, and which keep
failing, with how often each has failed, why it failed when it was last tried, and when it is tried
next. The catch-up is done when the kept and held numbers are equal. The reason is recorded on the
failing fact by the scheduled pass, by a worker's start and by an arriving fact that meets the
failure. The scheduled pass and a worker's start also write it to the worker's
`settlement.prepaid_balance.kept_facts_account_failed` log each time they try the account. If the
failure itself cannot be recorded, that is logged too, the account is tried again on the next pass
without a wait, and the pass goes on to other accounts.

A refund made at the processor outside Payments produces no refunded fact, whether the setting
is on or off. Payments shows it to operators beside any refund creation the processor refuses for
that payment, and keeps that creation's reservation while the other refund is live, because its
money went to the original payment method and was never taken off the lot.

With a creation held, an operator settles it ([#14116 Let an operator settle an outside refund that keeps a refused card refund on hold](https://github.com/chase-sets/chase-sets/issues/14116)):
the operator names every outside refund, Payments checks that they are the whole difference
between the processor's complete list and its own record, and Settlement releases the refused
refund's reservation and takes each outside refund off the lot, all in one Wallet write or not at
all. It writes the events a released and a paid refund already write, so no reader of the Wallet
stream changes. It refuses when the lot cannot cover the outside refunds, and while a debit Wallet
Adjustment posted since the funding is neither reversed nor named as being about something else,
because that debit may already stand for the same refund. Payments records the request before it
asks, so an answer that was lost is found out instead of asked for twice.

With no creation held there is nothing to end, and the operator posts a debit Wallet Adjustment for
the refunded amount. It comes from available balance, so the account can show a negative balance,
with payouts blocked, until earnings cover it. If a creation is refused and held later, the
settlement asks for that adjustment to be reversed first.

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
- Payments asks Settlement for this setting (`prepaidBalanceSwitch`, bound in the API and the worker).
  While it is off, or where nothing binds it, Payments quotes and starts no funding, and its
  reconciliation closes idle forms but not a bank debit in processing. A form open at the switch can still charge until
  that run; the capture is kept, so the Wallet does not show it until the setting is on again.

### Rolling back

After the first bank payment starts, run a bank-aware reader and reconciler even after taking
bank accounts out of the policy. The steps below describe the original prepaid rollout only.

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

### Wallet snapshots

A Wallet is loaded from its latest snapshot and the events after it
([#13841 Load a wallet from its latest snapshot instead of its whole history](https://github.com/chase-sets/chase-sets/pull/13841)).
The Wallet's state now has members for Prepaid Balance, so its snapshot version is 2. A snapshot
of another version is never read: the Wallet is replayed in full instead, and the next snapshot
replaces it. This holds whether or not the setting is on, because the state has the new members
either way.

- An image from before this release reads version 1 only. It ignores a version 2 snapshot and
  replays the Wallet in full, which gives the same state as before for a Wallet with no prepaid
  event.
- While images of both versions run, each replaces the other's snapshot when it crosses the next
  hundred events, and each ignores what the other wrote. A snapshot is replaced only by one taken
  at a later event. The cost is full replays until the older image is gone; no state is read
  across versions.

Returning a failed refund to its lot adds an event type and a reservation status to the Wallet's
state. The release that does it therefore saves snapshots at version 3, by the same rule and at the
same cost: it replays a version 2 snapshot's Wallet in full and replaces the snapshot.

## Compatibility

A Wallet with no prepaid events decides and replays exactly as before: its events, ledger entries
and balances have the same shapes and figures. The new fields appear on an event only when prepaid
money moved. Existing rows default the new columns to zero.

## Consequences

- A label or checkout credit can be paid from added funds by an account with no sales.
- An account with a negative available balance can neither spend nor take back to its source the
  added funds that cover what it owes.
- Native runners that fold the Wallet stream or mirror the changed SQL must be updated before the
  setting is turned on anywhere they run.
- A refund asked for while the setting was off was refused before anything was reserved or sent to
  the processor, and that answer is final for that refund ID. Whoever called
  `POST /account/wallet-fundings/{id}/refunds` meets it: the Money page's Withdraw, or
  another client. They ask again with a new refund ID once the setting is on and the funding is
  credited; each new Withdraw form does that. No operator action is needed.
- The Money page, checkout and the label review offer adding funds only where Payments says the
  account can. The Money page also leads to Withdraw, which asks for one refund of each
  payment that has unspent money.
