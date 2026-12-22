# Payments account risk source projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`payments-account-risk-source-projection` group (target Payments, revision 2):
its Settlement subscription (`settlement.payout-review-hold.placed` and
`.released`, checkpoint `payments-account-risk-source-projection:settlement:v1`,
manifest order 30) and then its Payments subscription (the payment fraud
warning and review facts, checkpoint
`payments-account-risk-source-projection:payments:v1`, order 31), both under
the group lease `projection-group:payments.payments-account-risk-source-projection`
on the shared runner's `run_group_fenced`, `recover_group_fenced` and
`retry_group_fenced`. Its settings are checked against
Payments' worker-graph contract and `context.json`, and its handlers and the
shared hold normalizer against the incumbent's text. This crate has no worker
selection, grant, readiness, wake, session or serving change.

Each fact becomes the one statement of the incumbent
`buildPaymentsSettlementAccountRiskSourceProjectionHandlers` or
`buildPaymentsPaymentsAccountRiskSourceProjectionHandlers` in
`payments_account_risk_sources`:

- A hold placed or released upserts the account's `payout_review_hold` at the
  fact's recorded time. The account is read through
  `normalizePayoutReviewHoldPayload`: a blank account, a reason outside 1 to
  500 UTF-16 units after JavaScript's `trim`, an unknown source or a present
  reference that is not a non-blank string throws, in that order, and poisons
  the stream on both sides.
- A fraud warning sets the flag, keeps the first flag time and counts the
  signal; a review opened sets the flag and counts the open review.
- A review closed binds `outcome !== "approved"`: it clears the flag only for
  an approved outcome on an account with no warnings, and decrements the open
  reviews to no less than zero.

Every other bind is a payload member as node-postgres sends it. PostgreSQL's
rejections (a time that is not a time, a missing account) quarantine the stream
on both sides and write nothing. The plan is `plan` in `src/lib.rs`; the
statement runs in `src/postgres.rs`.

## Differences from the incumbent

- Recovery is the incumbent's `truncate-owned-tables` `rebuildProjectionGroup`
  over both subscriptions: a lost marker on either member, a stale revision or an
  operator's rebuild starts one rebuilding generation, truncates
  the table once and clears both checkpoints, ledgers and markers. The fraud
  counts add to the stored row, so a replay over kept rows would count each
  warning and open review again; replay rounds run Settlement then Payments
  until a round finds both caught up; that round settles the generation once
  neither member has a blocked stream. A blocked stream, or a stalling bind the
  incumbent applied on handback, leaves the rebuild unfinished.
- An operator's retry names the member by its checkpoint and retries one of
  its blocked streams, as the incumbent's retry on that subscription does.
- A payload that is not an object stalls the member without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the member rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. Neither source writes
  one. A Payments stall after Settlement committed its page leaves that page;
  the checkpoint moved with it, so the incumbent continues from there at handback.

## Evidence and cutover

`payments-account-risk-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's group runner on separate schemas of one
disposable database, with Settlement and Payments facts in separate source
schemas and roles whose positions do not overlap. It compares every column of
the table as the server renders it, both checkpoints, the ledger and
quarantine through:

- holds placed and released with a padded account, a reference and a 250-emoji
  reason, repeated warnings, reviews closed approved with and without
  warnings, a review closed before any row, an offset time and a number account
- handback in both directions
- PostgreSQL's rejections and a deferred later fact on a quarantined stream
- a Payments stall after Settlement committed its page
- the normalizer's refusals quarantining Settlement streams and halting the
  later Payments member on both sides
- recovery: one member's lost marker resetting and replaying both against the
  incumbent's `syncProjectionGroup` (rows, checkpoints, ledger, quarantine and
  generation), an operator rebuild against `rebuildProjectionGroup`, member
  retries (still blocked on each member, nothing blocked, a checkpoint outside
  the group) against the incumbent's retry, and a reset with blocked streams
  that leaves both rebuilds unfinished

The group is not required during bootstrap. Its cutover still needs the
runbook's readiness fingerprint and handback rehearsal, and a census of stored
facts for array or object members, which would stall the native group.
