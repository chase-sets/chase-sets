# Settlement account risk source projection runner

The opt-in `native-postgres` feature runs one leased pass of
`settlement-account-risk-source-projection` (target Settlement, revision 3)
over its four members under the group lease
`projection-group:settlement.settlement-account-risk-source-projection`:

1. Identity (order 20, checkpoint
   `settlement-account-risk-source-projection:identity:v1`): accounts created,
   badges assigned and removed, and shipping addresses added, updated and
   archived.
2. Marketplace (order 70, checkpoint
   `settlement-account-risk-source-projection:marketplace:v3`): reviews
   submitted, updated, withdrawn and revealed, their scoring dispositions, and
   the five review hold facts.
3. Payments (order 71, checkpoint
   `settlement-account-risk-source-projection:payments:v1`): Stripe fraud
   warnings, fraud reviews opened and closed, and published checkout
   affordances.
4. Settlement (order 72, checkpoint
   `settlement-account-risk-source-projection:settlement:v1`): payout review
   holds placed and released.

It also runs the group's replay-only reset-and-replay recovery over the four
subscriptions and the operator's blocked-stream retry on any member. Its tests
pin its settings to Settlement's worker-graph contract and `context.json`, and
its statements and their binds to the incumbent's text in
`../account-risk-source-projection.ts`. The host serves it as the
`settle-risk` group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the steps the incumbent handler awaits, in
its order and in the pass's transaction:

- An account records when it was created (its own `createdAt`, else the fact's
  time), and only the first time is kept. Only the Trusted Seller badge is
  read, and a badge fact on a stream that is not an account's is refused.
- An address is stored under its normalized country, postal code, state, city
  and lines, joined by `|`, with JavaScript's whitespace, trimming and
  lowercasing. The account, the accounts sharing the key it replaced and the
  accounts sharing its new key each recount the clusters they share.
- A review writes its source row and recounts its subject's reviews as a
  seller: buyer-authored, active, revealed, not held, scored as included, and
  on an order that carries a trust signal for that seller.
- A fraud warning, opened review or closed review sets the account's flag and
  counts. Published checkout affordances store each saved instrument's cluster
  key and recount the accounts that share it.
- A payout review hold is written only when its stream version is newer than
  the stored one.

Values are bound as node-postgres sends them: `undefined` and `null` as SQL
NULL, a string as itself, a number or boolean through `String`, and held
directions as a PostgreSQL array literal. A payload the incumbent's handler
throws on (an address or instrument list it cannot read, a scoring fact it
cannot normalize) and PostgreSQL's rejections (a missing account, a time that
is not a time) quarantine the stream on both sides. The plan is in
`src/lib.rs`, the statements in `src/sql.rs`, and they run in
`src/postgres.rs`.

## Differences from the incumbent

Each of these stalls the member without writing, so it needs a handback to
pass; the incumbent applies the fact or quarantines it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- an array or object where a handler binds a value, such as an account id, a
  rating or a cluster key. Held directions are the exception and are bound as
  the incumbent binds them.

The commands behind these facts write neither. The census before wiring should
look for them.

## Evidence and cutover

`settlement-account-risk-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's group runner on separate schemas of one
disposable database with Settlement's deployed schema, with each source's
facts in its own schema and role at positions that do not overlap. It compares
every column of the four tables, the four checkpoints, the ledger and
quarantine through:

- accounts, badges, addresses and instruments that share clusters, stop
  sharing them and carry keys that are not text
- reviews that count and do not, their scoring and holds, fraud signals and
  payout review holds
- handback in both directions, and the stall above with its handback
- every member's rejections and blocked streams, each halting the members
  after it
- recovery: a lost marker, an operator rebuild, member retries and a reset
  with blocked streams

Payout holds, clearance and seller checkout risk read these tables, so a stall
delays those decisions. Seller checkout risk publishes the row's `revision`,
which every write raises.

The reset is replay-only, so a rebuild on either side applies every fact again
over the rows it kept: fraud warnings are counted again and every revision
rises. Nothing in Settlement reads the fraud warning count or the open review
count, but the count decides whether an approved review clears the fraud flag,
so an account with a warning keeps its flag, as it does without a rebuild.
Truncating the tables instead would lower `revision`, so this port keeps the
incumbent's strategy.

Beyond the group's own tables, the native role needs SELECT on
`settlement_order_trust_signal_sources`, which the payment source projection
writes. The native host can serve the group only where all four sources are
mounted. Its cutover needs the runbook's readiness fingerprint, bootstrap
ordering and handback rehearsal like any other group.
