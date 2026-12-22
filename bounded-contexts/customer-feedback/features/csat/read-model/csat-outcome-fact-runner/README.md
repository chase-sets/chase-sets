# CSAT outcome fact projection runner

The opt-in `native-postgres` feature runs one leased pass of
`customer-feedback-csat-outcome-fact-projection` (target Customer Feedback,
subscription `customer-feedback.csat-outcome-fact-projection`, revision 1) over
its nine members under the group lease
`projection-group:customer-feedback.customer-feedback-csat-outcome-fact-projection`.
Each member's checkpoint is
`customer-feedback-csat-outcome-fact-projection:<source>:v1`:

| Order | Source                | Facts                                                                                   |
| ----- | --------------------- | --------------------------------------------------------------------------------------- |
| 1     | `auth`                | `auth.session.started`                                                                  |
| 2     | `identity`            | `identity.registration.completed`, `identity.onboarding.completed`                      |
| 3     | `discovery`           | `discovery.search-session.started`                                                      |
| 4     | `fulfillment`         | `fulfillment.shipment.delivered`                                                        |
| 5     | `payments`            | `payments.payment-captured`                                                             |
| 6     | `settlement`          | `settlement.payout.completed`                                                           |
| 7     | `platform-operations` | `support.support-request.resolved`                                                      |
| 8     | `marketplace`         | `marketplace.listing.published`, `marketplace.offer.accepted`, `marketplace.review.submitted` |
| 9     | `inventory`           | `inventory.item.created`, `inventory.item.adjusted`                                     |

It also runs the group's truncating reset-and-replay recovery over the nine
subscriptions and the operator's blocked-stream retry on any member. Its tests
pin its settings to Customer Feedback's worker-graph contract and
`context.json`, its statement to the incumbent's text, and the incumbent
sources it ports by fingerprint.

The shared runner owns the sessions, lease, transaction, application ledger and
quarantine. The projection publishes no realtime change. Each fact inserts at
most one row in `customer_feedback_csat_outcome_facts`, and a key already
stored keeps its row, so a replay changes nothing.

`src/outcomes.rs` builds the row:

- The actor is always the stored event's own audit. An inventory adjustment
  takes its account from the audit too; every other fact takes it from the
  payload.
- Values are bound as node-postgres sends them, and the key's text is made from
  numbers, booleans, null and missing members as a JavaScript template does.
- A capture without a `sourceContext` member writes nothing. A stored null
  counts as one.
- A listing missing its own id, seller or time is written from its embedded
  `csatOutcomeFact` only when every member the incumbent checks holds.
  Otherwise it writes nothing.

## Differences from the incumbent

Each of these stalls the member, and the ones after it, without writing, so it
needs a handback to pass:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- an array or object where the incumbent makes text or binds a value: an id, an
  account, a time, an authentication method, a reason code or a review's author
  role;
- an embedded legacy listing time in a form the shared `time` module does not
  evaluate. It reads ISO times and PostgreSQL's text form. The incumbent takes
  whatever `Date.parse` accepts and skips the rest.

The census before wiring should look for all three in the stored events of the
nine sources. One stored value of these is enough to stall every native rebuild
at its member: the rebuild starts from the first event and needs a handback
too.

## Evidence and cutover

`../csat-outcome-fact-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's group runner on separate schemas of one disposable
database, with each source's facts in its own schema and role at positions that
do not overlap. It compares every column of the table, the nine checkpoints,
the ledger and quarantine through:

- every outcome with its own actor, and the members JavaScript reads loosely
- embedded legacy listings, sound and unsound, and keys repeated from another
  stream
- handback in both directions, and the stalls above with theirs
- the handlers' and PostgreSQL's refusals and blocked streams of an early, a
  middle and the last member
- recovery: a lost marker, an operator rebuild, a truncate a foreign key
  refuses, member retries, and a native rebuild that stalls on a stored array
  with blocked streams and is taken over by the incumbent

A pass over nine sources holds eleven sessions, so wiring the group needs that
headroom in the staging connection envelope. Nothing reads the table yet: a
stalled member delays no page and no other projection. The cutover needs the
runbook's readiness fingerprint, bootstrap ordering and handback rehearsal like
any other group.
