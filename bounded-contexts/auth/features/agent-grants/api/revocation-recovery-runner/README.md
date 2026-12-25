# Agent grant revocation recovery

The opt-in `native-postgres` feature runs one leased pass of
`auth.agent-grant-revocation-recovery`, the worker job that finishes the revocations
of agent grants that a crash or a failure cut short. The API begins a revocation and
usually ends it at once. This job takes up what it left.

This crate selects nothing. A worker hands a job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

A revocation goes through five phases, each one event of
`identity.agent-grant-revocation-<digest>`:

1. It is on record. A grant that was revoked before there were such records is adopted,
   with the time and the reason it was revoked with. A blank reason is recorded as none,
   and one of more than 128 characters is cut to that.
2. Identity shows the grant as revoked, once every store that read it has closed its key.
   No store other than Marketplace reads grant keys.
3. Payments has removed the payment methods saved under it, also those that only their
   setup says the agent asked for, and told checkout which ones the account still has. A
   list that does not fit in one event is told in several, in one append.
4. Auth has ended the webhook deliveries that no other active grant permits, and those
   whose grants cannot be read.
5. It is complete, and so is its work row.

What a phase is about is done before the phase is recorded, and doing it again changes
nothing. So a pass that dies anywhere is finished by a later one, native or not, and a
revocation is only ever recorded as complete once all of it is done. Nothing here gives
access back, and the job asks nothing outside of the platform's databases. What a revocation
covers is under Revocation Support in
[Agent order-update webhooks](../../../../docs/agent-webhooks.md).

Payments changes an account's methods, and tells checkout of them, only while it holds that
account's advisory lock. Each of the job's transactions that does either takes the same
lock first. So no method can be saved under a grant after it was removed, and no list of
methods replaces a newer one.

## A pass

- It takes the lease `job:auth.agent-grant-revocation-recovery` and claims the job's row
  in `platform_scheduled_runners`. It leases up to 50 open revocations for 30 seconds, as
  the incumbent does, and none until recovery is turned on.
- No grant is started later than 10 seconds into a pass and none takes a step after 40.
  What a pass did not reach is due again at once.
- `due` counts the grants it leased, `ran` those whose revocation is complete and `acted`
  those it took further itself. Every other one it reached is listed by the digest of its
  account and id, with one of these codes:
  - `record-refused`: what is stored is not what the incumbent writes, or does not allow
    the next step. No attempt will get further until somebody looks at it.
  - `record-unavailable`: a context could not be reached, or the grant or the account's
    payment methods were locked for longer than two seconds.
  - `closure-pending`: a store that read the grant has not closed its key yet. A later pass
    asks it again.
  - `cut-short`: the pass ran out of time.
- When the lease is lost, or the end of a transaction is not confirmed, the pass ends. The
  transaction it was in is undone or finished as a whole.

## Differences from the incumbent

- A pass is claimed once an interval and ends in time. The incumbent runs whenever its
  worker polls, for as long as there are grants left.
- The grants are taken in the order they are due.
- One that failed is named in the result and does not fail the pass.
- The payment methods of a grant are removed, and their audits written, in one statement.

## Evidence and cutover

`revocation-recovery-native-runner-parity.db.test.ts` runs the example binary against the
incumbent's own job over two copies of the deployed schemas of Identity, Auth and Payments,
and of the journals Marketplace keeps. It compares every row of every table, the events and
their wakes. It covers the reasons a grant can be adopted with, a stop after each step and in
the middle of four, refusals, fifty that cannot be read, deliveries over several pages, a
list of payment methods over several events, closures, each context out of reach, the API at
work on the same grants, a killed pass, a stolen lease, locked grants, handover in both
directions, and payment methods that are saved or locked meanwhile. It does not cover a pass
that is cut short after 40 seconds.

The job binds Identity as its own context, then Auth, Marketplace, Payments and the control
plane. The host announces what it commits in Identity and in Payments. Their roles need:

- Identity: SELECT and UPDATE on `identity_agent_grant_revocation_work` and
  `identity_linked_platform_authorizations`; SELECT and INSERT on `event_store_events`,
  `event_configuration_store_identity` and `event_configuration_guard_history`; SELECT,
  INSERT and UPDATE on `event_store_streams` and `event_configuration_journal_heads`; and
  USAGE on the sequence of the events' position;
- Auth: SELECT and UPDATE on `identity_agent_webhook_deliveries`;
- Marketplace: SELECT on `event_configuration_store_identity`; SELECT and INSERT on
  `event_configuration_guard_history`; and SELECT, INSERT and UPDATE on
  `event_configuration_journal_heads`;
- Payments: SELECT, INSERT and UPDATE on `payments_revoked_agent_grants` and
  `event_store_streams`; SELECT and UPDATE on `payments_saved_checkout_instruments`; SELECT
  on `payments_saved_checkout_setup_sessions`; SELECT and INSERT on
  `payments_saved_checkout_instrument_audit` and `event_store_events`; and USAGE on the
  sequence of the events' position;
- the control plane: SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the
  lease grants every group needs.

Before cutover, look at the revocations that are still open. Their codes in a pass's result
say what each one waits for.

The incumbent's worker keeps the job's lease between its runs, so native passes are
`contended` until that worker has stopped. `scripts/agent-grant-revocation-release.mjs`
counts the job's completed and failed runs in the worker's log. A native pass that finished
at least one revocation is a completed run there. Each grant a pass could not finish is an
error of its own, and does not make the run a failed one.
