# Appeal interest projection runner

The opt-in `native-postgres` feature runs one leased pass of
`account-appeal-interest-projection` (target Platform Operations, subscription
`platform-operations.account-appeal-interest-projection`, revision 1) over its
two members under the group lease
`projection-group:platform-operations.account-appeal-interest-projection`:

1. Identity (order 84, checkpoint
   `account-appeal-interest-projection:identity:v1`):
   `identity.account.suspended`, `identity.account.reactivated` and
   `identity.account.closed`.
2. Marketplace (order 85, checkpoint
   `account-appeal-interest-projection:marketplace:v1`):
   `marketplace.listing.operator-unlisted` and
   `marketplace.listing.auto-unlisted`.

It also runs the group's replay-only reset-and-replay recovery over the two
subscriptions and the operator's blocked-stream retry on either member. Its
tests pin its settings to Platform Operations' worker-graph contract and
`context.json`, its statements to the incumbent's text, and the incumbent
sources it ports by fingerprint. The host serves it as the `appeal-interest`
group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger and
quarantine. The projection publishes no realtime change. Each fact names at
most one enforcement action, and
`platform_operations_account_appealable_actions` keeps who that action was
taken against and the fact that recorded it:

- An account's enforcement names its own action. The owner is the account whose
  stream it is. Exactly empty data predates enforcement records and names none.
- A listing's removal names its action and owner in `listingEnforcement`, read
  by the reported content runner's port of Marketplace's closed payloads. An
  automatic removal without that record is historical and names none.
- Anything else that does not attribute its action completely blocks its
  stream.

The first attribution of an action is never rewritten. The same one again
changes nothing. Another one blocks its own stream and marks the first row
`conflicted`, so an appeal against it reads as indeterminate.

## Differences from the incumbent

- The incumbent writes that mark on its own connection after the fact has
  rolled back. This port writes it in the transaction that records the
  quarantine (`Handler::on_rejection` in the shared runner), so the two commit
  together under the pass's lease and generation. The stored rows are the same.
- A listing removal timed before the year 1000 stalls the member without
  writing, so it needs a handback to pass; the incumbent applies it. The
  commands behind these facts take the time from the clock. The census before
  wiring should look for one in the stored events. A later replay from the
  start stalls on it again.

## Evidence and cutover

`../account-appeal-interest-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's group runner on separate schemas of one
disposable database, with each source's facts in its own schema and role at
positions that do not overlap. It compares every column of the registry, the
two checkpoints, the ledger and quarantine through:

- each fact that names an action, the historical ones that name none and a
  seeded owner
- each kind of refused record, owner and stream of each member
- an action claimed again on its own stream in a later page, and from another
  stream and owner in the same page, with the mark and the quarantine record
  written by one transaction
- the same conflict as its page's only refusal, for each member
- handback in both directions, and the stall above with its own
- recovery: a lost marker, an operator rebuild, member retries and a reset with
  blocked streams, which keeps every mark

The cutover needs the runbook's readiness fingerprint, bootstrap ordering and
handback rehearsal like any other group.
