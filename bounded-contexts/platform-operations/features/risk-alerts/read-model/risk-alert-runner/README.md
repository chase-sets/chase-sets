# Risk alert queue projection runner

The opt-in `native-postgres` feature runs one leased pass of
`risk-alert-queue-projection` (target Platform Operations, subscription
`platform-operations.risk-alert-queue-projection`, revision 1) over its four
members under the group lease
`projection-group:platform-operations.risk-alert-queue-projection`:

1. Identity (order 62, checkpoint `risk-alert-queue-projection:identity:v1`):
   `identity.account.created`.
2. Marketplace (order 63, checkpoint
   `risk-alert-queue-projection:marketplace:v2`):
   `marketplace.listing.created` and `marketplace.review.submitted`.
3. Payments (order 64, checkpoint `risk-alert-queue-projection:payments:v1`):
   `payments.payment-created` and `payments.payment-disputed`.
4. Platform Operations (order 65, checkpoint
   `risk-alert-queue-projection:platform-operations:v1`):
   `platform-operations.risk-alert.action-recorded`.

It also runs the group's replay-only reset-and-replay recovery over the four
subscriptions and the operator's blocked-stream retry on any member. Its tests
pin its settings to Platform Operations' worker-graph contract and
`context.json`, its handler sets to `index.ts`, its statements to the
incumbent's text (with a fingerprint of the whole of `../projection.ts` and
`../../domain/risk-alert-threshold-policy.ts`), and its policy read to the
platform-policy resolver's. This crate has no worker selection, grant,
readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the steps the incumbent handler awaits, in
its order and in the pass's transaction:

- An account records when it was created (its own `createdAt`, else the
  fact's time), dates the reviews its owner had already written, and recounts
  every account those velocity sources belong to.
- A listing, a review and a payment each upsert a velocity source and recount
  its account. A payment also counts each seller payout with a truthy
  `sellerAccountId`, and a dispute counts only those.
- An operator's `acknowledge` or `request-manual-payout-review` sets the
  alert's status and last action. Any other action writes nothing.

A recount is `refreshAccountAlerts`: it resolves the threshold policy, runs
the incumbent's counters query over windows ending at the fact's time, and
upserts each alert whose thresholds are met. The counters come back as text
and are compared as `Number` reads them, `account_created_at` as `new Date`
reads PostgreSQL's text (whole milliseconds, and an infinity is no date, so it
raises no age alert). Evidence and thresholds are written as `JSON.stringify`
writes them into jsonb columns. The alert id replaces each UTF-16 unit outside
`[A-Za-z0-9_-]` with an underscore, as the incumbent's `replace` without the
`u` flag does.

The policy is `platform-operations.risk-alert-thresholds` at the current
instant: the first active `platform_policy_documents` row, by
`effective_from`, `updated_at` and `document_id` descending, whose window
covers now, decoded as `decodeRiskAlertThresholdPolicyValue` decodes it. With
no such row, or with a value the incumbent refuses, both sides use the compiled
default.

Values are bound as node-postgres sends them: `undefined` and `null` as SQL
NULL, a string as itself, a number or boolean through `String`. An amount
`moneyToCents` refuses, and PostgreSQL's rejections (a missing id or account, a
time that is not a time), quarantine the stream on both sides. The plan is
`plan` and `alerts` in `src/lib.rs`, the policy is in `src/policy.rs`, and the
statements run in `src/postgres.rs`, each checked for the placeholder types
PostgreSQL infers.

## Differences from the incumbent

Each of these stalls the member without writing, so it needs a handback to
pass; the incumbent applies the fact or quarantines it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- an array or object where a handler binds a value or puts it through
  `String`, such as an account id or a payout's `orderId`;
- a threshold written as a string or an array, which `Number` coerces and this
  port does not, unless another field of the same policy is refused;
- an account or policy time outside the years 100 through 9999, or an
  infinite policy window;
- a failed policy read. The incumbent catches it and serves the last documents
  it loaded or the default, though a statement that failed inside the
  projection's transaction fails the fact there too.

The commands behind these facts and the policy commands write none of the
first four. The census before wiring should look for them.

The incumbent's resolver may serve documents it read up to a second earlier,
where this port reads them in the pass's transaction. Both sides resolve the
policy when they apply a fact, so a replay recounts old facts under the
policy current at replay time, on either side.

## Evidence and cutover

`risk-alert-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's group runner on separate schemas of one disposable database,
with each source's facts in its own schema and role at positions that do not
overlap. It compares every column of the three tables, the four checkpoints,
the ledger and quarantine through:

- every alert kind at and under its thresholds, listing currencies, account
  ages, payout shapes, disputes by count and by rate, and operator actions
- an author whose account arrives after their reviews, and re-raised alerts
- the active threshold policy, its windows, and values the incumbent refuses
- handback in both directions, and the stalls above with their handback
- PostgreSQL's and the handler's rejections and blocked streams
- recovery: a lost marker, an operator rebuild, member retries and a reset
  with blocked streams

The group is required during bootstrap, and Marketplace and Payments are
optional sources mounted only when present. The native host can serve the
group only where all four are mounted. Its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group. Beyond the group's own tables, the native role needs SELECT on
`platform_policy_documents`, which Platform Operations'
`platform-policy-document-projection` writes.

Commands read these tables: `recordRiskAlertAction` in `../../api/runtime.ts`
looks up the alert here, and refuses a payout review request on an alert that
is not a candidate for one. A stall delays those decisions as well as the
operator queue.
