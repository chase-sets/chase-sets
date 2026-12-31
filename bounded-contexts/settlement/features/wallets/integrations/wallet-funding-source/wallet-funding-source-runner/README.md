# Settlement wallet funding source runner

The opt-in `native-postgres` feature runs one leased pass of
`settlement-wallet-funding-source-projection` (source Payments, target Settlement,
subscription `settlement.wallet-funding-source-projection` version 1, revision 1,
checkpoint `settlement-wallet-funding-source-projection:payments:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Settlement's worker-graph contract and `context.json`, and its
rules against the incumbent's text. This crate has no worker selection, grant,
readiness, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger and
quarantine. Each fact Payments reports of money an account adds by card becomes the
command `buildSettlementWalletFundingSourceHandlers` gives that account's wallet:

- A captured funding is credited as a lot of its own, without the card fee.
- A paid refund ends its reservation. One that matches no open reservation is
  recorded on the wallet and debits nothing.
- A refund that failed after it was paid returns its money to the lot, once Payments
  has nothing on record against that.
- A lost dispute takes the disputed amount and its fee back. One that is open or won
  passes by.

The wallet and its rules come from the label postage runner, so each has one native
copy. The appends commit with the fact's rows, its ledger row and the checkpoint. The
ledger row records no output position, because the incumbent registers a projection
and not a reaction. The commit wakes are sent only when the host names Settlement.

## Whether added funds are held

The host says once, before the first pass, whether Settlement holds added funds
(`SETTLEMENT_PREPAID_BALANCE_ENABLED`), with `postgres::prepaid_balance`. Until it has,
every fact stalls the group.

While it is off a fact is only kept, in `settlement_wallet_funding_kept_facts`, with
the tenant, audit and trace its command will be given. Once it is on, an arriving fact
first applies the facts kept for its account, in the order they came, and then those of
up to 25 other accounts. The worker's own catch-up at its start stays with its process.

`postgres::catch_up_kept` does the same with nothing arriving, for a scheduled job of
Settlement's: `settlement.payout-reconciliation` calls it before its payouts, for up to
100 accounts. Each account has a transaction of its own, so one that fails stops no other.
When its wallet moves meanwhile, it is taken up to three times. When it cannot be settled at
all, that is recorded with a fixed sentence and the account waits like any other that failed.
A slow one is not taken again once the time for the kept facts has run out, but one statement
can still wait for a lock as long as the schedule lets it.

A kept fact that cannot be applied stays, with every later fact of its account behind
it, and the account is tried again after a minute, then two, up to an hour. Some facts
are held for an operator instead and never applied by themselves:

- `refund-without-reservation`: a refund was paid for a funding that was never credited
  here. All of that funding's facts are held.
- `refund-failure-contradicted`: Payments also has it on record that the failed refund
  was paid. Only that fact is held.
- `set-aside-by-operator`: an operator set it aside. The funding's later facts are held
  with it.

For the second the incumbent asks Payments through a port. This runner reads the
funding's own stream with the source session and folds it as Payments does. The scheduled
job has no source session: it reads those streams in a step on Payments first, only for
accounts with a waiting refund failure. When Payments cannot be read, the failure waits, and
the pass does not ask again. A refund failure that is kept only after that read is not judged
by it: the account is taken again.

## Grants

- Payments source: SELECT on the event store and its position sequence.
- Settlement target: SELECT, INSERT, UPDATE and DELETE on
  `settlement_wallet_funding_kept_facts`; INSERT on
  `settlement_wallet_funding_kept_fact_actions`; USAGE on both tables' sequences; SELECT
  and INSERT on `event_store_events`; SELECT, INSERT and UPDATE on
  `event_store_streams`; USAGE on `event_store_events_global_position_seq`; and the
  group's lease, checkpoint, ledger, cascade progress, quarantine, generation, revision
  and marker tables.

The scheduled job needs the Settlement grants but for those of the group's own tables, and
the same SELECT on Payments' event store.

## Differences from the incumbent

Each of these stalls the group at its fact, so it needs a handback to pass. Payments
writes none of them:

- a payload that is not an object, which the incumbent's page read refuses itself
- an id that is missing, blank, not text or has space around it
- an amount that is not written with two decimals, or a refund, a funding or its gross
  amount that is not above zero
- another currency than `usd`
- a missing time, or one that is not an ISO time
- a member of a stored wallet or funding fact in a shape its context never writes

While added funds are off only the first two apply to a fact, because its command is not
read before it is applied.

- When a kept fact waits because a wallet or a funding has a history its aggregate
  refuses, the reason kept with it is a fixed sentence and not the aggregate's own words.
- A database error ends the group's pass, which runs again. The incumbent can record it as
  the reason a kept fact failed, as the scheduled job does here, with a fixed sentence.
- When another command moves a wallet's stream between the read and the append, this
  runner rolls the page back and decides the fact again in the same pass, up to the
  shared runner's limit.
- The wallet is read from its first event. The incumbent starts from its latest snapshot.

## What an operator sees

An arriving fact the wallet refuses, with nothing kept before it for its account,
quarantines its funding's stream on both sides and rolls back everything it wrote:

- a funding that is credited already with another amount
- a dispute that is recorded already with other figures
- a wallet whose history its aggregate refuses, such as an entry with no amount. One that
  only this runner cannot read, a member in a shape Settlement never writes, stalls the group
  instead, as listed above

A kept fact refused for the same reasons waits as described above, and an operator can
set it aside once it has failed three times.

## Replay

The group's reset is replay-only, as `context.json` declares. A replay gives each command
again, and a funding, a refund or a dispute that is decided already changes nothing. A
kept fact stays as it is. An account that still waits after a failure has its other facts
kept again behind the one it waits for, and they change nothing when they are applied.

## Evidence and cutover

`wallet-funding-source-native-runner-parity.db.test.ts` runs the crate's example binary
against the incumbent's own subscription on separate schemas of one disposable database.
It compares the appended wallet events, stream heads, kept facts with their reasons and
waits, operator actions, ledger, quarantine and the row count of every table through:

- facts kept while added funds are off, and applied in order once they are on
- refunds paid, failed, repeated and without a reservation, and lost disputes
- a failed refund that waits for, and one that is held by, a report that it was paid
- a kept fact that is refused, waits longer each time, is set aside and is returned
- more waiting accounts than one arrival catches up
- the same facts applied by a scheduled pass with nothing arriving: with added funds off
  and on, while Payments cannot be asked, with a refund that fails while the pass runs, with
  a stored fact it cannot read, and with more accounts than one pass takes
- handback in both directions with increasing fencing tokens, and the commit wakes
- a replay, an operator's rebuild and a failure after the appends
- the stalls above, the throws and their retries

Cutover still needs the runbook's readiness fingerprint and handback rehearsal, a census
of stored funding facts and wallet events for the stalling shapes above (run with the
environment's own setting as `prepaid`), and a check that
no stream is blocked and that the group's generation is `active`. Every worker that can
hold the group has to be given the same setting.
