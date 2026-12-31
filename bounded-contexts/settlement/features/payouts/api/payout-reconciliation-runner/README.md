# Payout reconciliation

The opt-in `native-postgres` feature runs the worker's
`settlement.payout-reconciliation` job. Each pass looks at the payouts that are not
settled: those on their way to a bank, those not sent yet whose page has not changed for
fifteen minutes, and failed ones whose money a pass can still settle. For ten days it
also asks once a day about each that was paid, because a bank can return one. It asks
Stripe how each stands, then completes it, fails it and credits the seller's wallet, or
sends what was never sent. Each pass records one run.

It moves money. A payout is a transfer from the platform to the seller's connected
account and a payout from there to their bank. A failed one is its transfer returned.
What the job is about to ask is recorded first, in the transaction that decides it. A
transfer or a payout that was asked for before is looked for at Stripe, and made only
when Stripe has none, whatever became of its key. A return asks how much of the transfer
is back already. So a pass that ended before it knew the answer is settled by asking,
not by sending again. Where Stripe's records leave it open, a person is asked and
nothing is made. A pass that only gets as far as the transfer records it, which changes
the payout's page, so the payout from there follows fifteen minutes later.

Only Stripe's last word closes a payout: it calls the request invalid, for a reason that
only the seller can change. The transfer then comes back, if there is one, and the
wallet is credited. After any other answer, or none, a later pass goes on. Once a payout
is more than an hour old, a person is asked too: when Stripe would not make a transfer or
a payout or could not be asked for an earlier one, when it refuses to say how a payout
stands, and when the seller has no account at Stripe to ask about. When Stripe was only
out of reach as it was asked how a payout stands, nobody is, however old the payout is.

While Settlement holds added funds (`SETTLEMENT_PREPAID_BALANCE_ENABLED`), a pass first
applies the facts about them that were kept, for up to 100 accounts, as
`../../../wallets/integrations/wallet-funding-source/wallet-funding-source-runner` does
for an arriving one. It begins no account after five seconds, which leaves the payouts
their time. An account that fails stops neither another nor the payouts, but one
that waits long for a lock can take the time in which the pass begins its payouts. The next
pass then goes on with them.

This crate selects nothing. A host runs the job by naming it. Before the first pass it
names the Stripe account with `chase_sets_stripe::keep` and Payments with
`contexts::keep`, and says whether added funds are held with the funding runner's
`prepaid_balance`. Until that is said, every pass fails.

## How it decides

- Only one caller at a time sends anything for a payout: the one that holds it in
  `settlement_work_claims` under `payout-provider-attempt`, for two minutes from when it
  last asked for it. The job asks again in the transaction that records what it is about
  to send. A pass ends within one minute, so the hold outlasts whatever it sends.
- A failure is on record before anyone looks whether another caller holds the payout.
  Whoever takes it later reads the failure and sends nothing. One who had it already may
  be sending, so the money is given back by them or by a later pass.
- A payout stays with the account at Stripe that its transfer and its payout were asked
  for, whatever the seller connects later. When those two differ, or its transfer would go
  to another account than its payout was asked for on, a person is asked and nothing more
  is sent.
- When nobody heard whether a failed payout's transfer was made, Stripe is asked. If it
  has none fifteen minutes after it was asked for, the wallet is credited without a return.
- What is asked again has to be what was asked before. Otherwise a person is asked and
  nothing is sent.
- Where a payout's own records contradict each other in one of these ways, Stripe is still
  asked how its payout stands. One that was paid completes it. One that failed gives no
  money back.
- Stripe's payout has to be the one on record, for the same amount, before it completes
  or fails anything. Otherwise a person is asked.
- What Stripe did and what follows from it are recorded together. So are a failure and its
  month, and the return of a transfer and the credits for it.
- When the wallet cannot be credited, the rest is recorded all the same and a person is
  asked. A transfer that is still out stays out until the wallet can be credited.
- A wallet that has a lost card dispute on added funds to pay for does so with the
  credit. Those entries do not name the payout.
- Payouts are taken one at a time. Half of a pass is kept for those that failed or were
  not sent, which take turns with the others, and in each half the one that a pass got to
  longest ago is first. So those that cannot be settled do not hold up the others.
- No payout is begun after the first ten seconds of a pass, and no sending or return
  after twenty: a later pass goes on. What was begun before takes one or two more requests
  and is finished. One that someone else settled just as Stripe
  acted for it is still looked at until second forty. An account's payouts are searched
  for ten seconds at most, and the next pass starts over. Until it ends, a pass holds back
  the other native jobs that wait on another service and Pricing's long jobs, and no
  projection.
- A worker that lost its lease still records what Stripe just did for it, and nothing
  else.
- What Stripe says of a request it refused is stored only when that closes the payout,
  as is why a bank refused one. Of any other answer the status is stored and logged, and
  no words.
- A person is asked about a payout that failed here and was paid at Stripe even when its
  page does not say yet that it failed.

## What it reports

What a person is asked is kept with the payout's operations, once for each reason, under
the same key in both runtimes, so neither asks again what the other did. The run counts
such a payout as ignored, unless something was recorded for it as well. When a payout is
paid, or its money is back, the job closes what that answers. A reason that comes back
after that is asked again.

The run's record has the incumbent's code for each error, such as
`provider:configuration:404`. It counts as skipped those that someone else took first.

A pass names each payout that a person is newly asked about, then each that Stripe or the
records refused, by its id and a short code. It counts the others as run. The worker logs
an error for each of the first eight names.

The accounts with kept facts count among what was due, but not in the run's record. After
the payouts, a pass names an account by its id with `kept-funding-held` when a fact of it is now held for an
operator, even if another one waits, `kept-funding-waits` when one could not be applied and is
tried again later, and `kept-funding-unavailable` when the database did not even let that be
recorded. The name `kept-fundings` says that the accounts could not be listed.

A person is asked once, so a name that is lost with a pass that ended early does not come
again. Every pass therefore also says what the payouts are worth that a person is still
asked about: `underReviewAmount`, the total of their net amounts. Each counts until the
job closes the question or the payout is settled, and in the second case for a week after
it was last asked about. The rows that keep the reasons say which they are. While the total
is above zero, the worker warns after each pass with the type
`settlement.payout-review-attention`, apart from the line that reports the pass.

The job does not add to `chase_sets_settlement_operations_total` and logs no
`settlement.operation`.

A person is asked about these:

- `transfer-on-record`, `transfer-still-out`, `transfer-not-returned`: it failed or must
  not be sent, and its transfer may still be out. No pass looks at one again that has only
  `transfer-still-out` left
- `transfer-unknown`: it failed, and Stripe could not be asked whether it has its transfer
- `transfer-unclear`, `payout-unclear`: Stripe's records do not settle what came of an
  earlier try, because there is more than one, a different one, or no end to the list
- `not-sent`: it is more than an hour old, and still tried
- `refusal-contradicted`: Stripe refused to make a payout that is on record as sent
- `payout-mismatch`, `another-payout`: what Stripe has under the reference is not this
  payout, or Stripe paid another than the one on record
- `paid-after-failure`: it failed here, and Stripe paid it
- `payout-not-found`, `payout-not-told`: Stripe has no such payout on its account, or
  refuses to say
- `account-missing`: the seller has no account at Stripe, and none is on record
- `accounts-differ`: its transfer and its payout were asked for on different accounts
- `debit-unmatched`: it failed, and the wallet still paid for it under another entry. No
  pass looks at it again for that
- `credit-refused`: it failed, and the wallet could not be read or takes no credit. Each
  pass tries again
- `request-differs`: it is not what was asked of Stripe before

Payout Reviews in `docs/runbooks/money-operations.md` says who settles each reason. One is
the native job's alone: `credit-refused`, which a later pass settles once the wallet takes
the credit.

Nobody is asked about these. A later pass looks again at a payout that is not settled:

- `stripe-refused-<status>`, `stripe-unreachable`, `stripe-unreadable`,
  `transfer-mismatch`: what Stripe answered. A transfer that did not come back is named
  so in each pass after the first
- `another-payout`, for one that failed: its page does not name the one on record yet
- `account-missing`, in the payout's first hour
- `payout-completed`, `payout-missing`, `currency-refused`, `history-unreadable`,
  `wallet-refused`, `record-refused`, `record-unavailable`: its own records do not allow
  it, or could not be read or changed

## Checks that were asked for

`run_requested_payouts` runs the lane `job:settlement.payout-reconciliation-jobs.lane-1`:
the checks that a seller or an operator asked for. A job has a unit for each payout that
was due when it was asked for. A unit asks Stripe how its payout stands and records what
comes of it as the scheduled job does, but in the context of whoever asked, and without
taking the payout for a pass. It returns the transfer of one that a bank refused, and
sends none. A payout without a reference at Stripe is skipped: the scheduled job sends it.
One whose page is gone, as during a rebuild, is left alone, without the note that the
incumbent keeps of it.

A unit that failed is not tried again, because the scheduled job checks its payout too.
Once every unit ended, however it did, the job is complete, and a run named after it is on
record. A job without units had nothing due, or its asker stopped before they were
written. The lane then cuts units for what is due by now, or completes it. The incumbent
does such a job in one go, and sends what was not sent.

One lane checks one payout at a time. The pass names the jobs that failed and does not say
what a person was newly asked; `underReviewAmount` of the scheduled job does.

## Evidence and cutover

`../payout-reconciliation-native-runner-parity.db.test.ts` runs the job against the
incumbent over two copies of the deployed Settlement schema, each with its own stand-in
for Stripe on the same machine, which can lose an answer, forget its keys and list a few
at a time. It compares what each asks and under which keys, the facts, operations, claims
and runs they record, the row count of every table, what Stripe is left with and the
schedule. The native job alone is then run beside another worker, killed as Stripe acts,
without its lease, late in a pass, with a wallet that takes no credit, and against answers
that do not fit. Both lanes do the same jobs too, and are compared the same way, with every
column of the jobs, their units and what their readers are told. So are passes with kept
facts of added funds, with the setting off and on. The funding runner's own parity spec
compares what becomes of each such fact.

The host binds Settlement, the control plane and Payments, of which it needs SELECT on the
event store and its position sequence. The target role needs:

- SELECT on `settlement_payout_pages`, `settlement_ledger_entry_pages` and
  `settlement_payout_readiness_pages`
- SELECT, INSERT and UPDATE on `settlement_work_claims`,
  `settlement_provider_operations`, `settlement_provider_idempotency_keys` and
  `event_store_streams`
- SELECT and INSERT on `settlement_reconciliation_runs` and `event_store_events`, and
  USAGE on its position sequence
- for the lane, SELECT and UPDATE on `settlement_payout_reconciliation_jobs`, SELECT,
  INSERT and UPDATE on `settlement_payout_reconciliation_work_units`, and SELECT and
  INSERT on `settlement_payout_reconciliation_job_events`
- SELECT, UPDATE and DELETE on `settlement_wallet_funding_kept_facts`, INSERT on
  `settlement_wallet_funding_kept_fact_actions` and USAGE on that table's sequence

Before the cutover, confirm that the worker's pods reach Stripe directly, since the host
uses no proxy, and that its key may list transfers and a connected account's payouts,
which both jobs do for a payout that was tried before. Time the list of due payouts on
the target against its ten seconds: `settlement_provider_operations` has no index on
`payout_id`. In the parity spec, a pass over 100 payouts took about half a second, against
a stand-in that answers at once and with few rows in every table. A handover or handback needs no pause. Both use the same claims, and each
payout is taken by one.
