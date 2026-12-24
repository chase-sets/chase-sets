# Liability reconciliation

The opt-in `native-postgres` feature runs the worker's
`settlement.liability-reconciliation` job. Each pass records one run: what the
platform owes its sellers (every wallet's available and pending balance, and the
payouts not yet sent or still on their way), what Stripe holds available for the
platform, the difference, and whether Stripe falls short by more than 1.00. It
never moves money.

This crate selects nothing. The worker's native host runs the job when
`WORKER_NATIVE_JOBS` lists it, which is empty by default. The host asks Stripe with
the account the worker itself moves money on. A worker without one keeps the job on
its TypeScript runner, which then compares against the stand-in gateway.

## Differences from the incumbent

- Stripe is asked first and the balances are read afterwards. The incumbent does both
  at once. Either way the two are not of the same moment, which is what the tolerance
  is for.
- Stripe has ten seconds to answer in full. The incumbent has no limit of its own.
- A balance without its `available` list, or with an entry in US dollars whose amount
  is missing or not a whole number of cents, records nothing. The incumbent reads a
  missing one as nothing held and would raise a shortfall. A redirect is refused, and
  the incumbent follows it.
- The incumbent logs each run with its amounts, at warning level when Stripe falls
  short. The host logs that the pass ran, at warning level when it recorded a
  shortfall, without the amounts. The recorded run carries them.

After any failure both record nothing and ask again at the next interval.

## Evidence and cutover

`../liability-reconciliation-native-runner-parity.db.test.ts` runs the job against the
incumbent over two copies of the deployed Settlement schema, with one stand-in for
Stripe on the same machine. It compares what each asks Stripe, the runs they record,
the row count of every table and the schedule.

The host binds Settlement and the control plane. The target role needs SELECT on
`settlement_wallet_pages` and `settlement_payout_pages`, and SELECT and INSERT on
`settlement_liability_reconciliation_runs`, whose insert names its key. No index serves either total, so each pass
reads both tables whole: time the statement on the target against its five seconds
before the cutover. Confirm there too that the worker's pods reach Stripe directly,
since the host uses no proxy.
