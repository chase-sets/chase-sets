# Support request page projection runner

The opt-in `native-postgres` feature runs one leased pass of
`support-request-projection` (source and target Platform Operations,
subscription `platform-operations.support-request-projection` version 1,
revision 1, checkpoint `support-request-projection:platform-operations:v1`),
its leased replay-only recovery and the operator's blocked-stream retry. Its
tests pin its settings to Platform Operations' worker-graph contract and
`context.json`, its handler set and statements to the incumbent's text, and
the domain functions it ports to their source files. This crate has no worker
selection, grant, readiness, wake, session or serving change.

It also runs `platform-operations.support-request-deadline-sweep`, the leased
job described under [The deadline sweep](#the-deadline-sweep).

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the 26 `support.support-request.*` facts, read under
the stream prefix `support.`, does in the pass's transaction what the
incumbent's `buildSupportRequestProjectionHandlers` does:

1. Sixteen case facts run one statement over `support_request_pages`:
   opened, evidence, affected line items, responses and offers, escalation,
   resolution, closure, cancellation, the two reminders and the return's
   delivery, dispute, decision and release. The resolution first passes
   `normalizeSupportResolutionForReplay` (`src/resolution.rs`).
2. Nine remedy facts read the case's page and write its remedy, approval
   workflow, presentation and closure fields together, through the domain's
   own functions (`src/remedy.rs`). A case without a page, or a fact about
   another remedy, writes nothing.
3. `platform-coverage-requested.v1` writes no page.

After any of them, whether or not a row changed, the fact records the
Operations Attention invalidation that the services'
`publishOperationsAttentionChanges(..., "support-request-deadline")` wrapper
adds: one summary patch naming only the source, on
`platform-operations:admin:operations-attention`.

The binds are node-postgres's over the payload: strings as themselves, numbers
and booleans through `String`, `undefined` and `null` as SQL NULL, and the
incumbent's `JSON.stringify` for `jsonb` parts, whose member order the column
does not keep. A handler that would throw, or a permanent PostgreSQL
rejection, quarantines the stream; a transient SQLSTATE retries.

The display reference is the incumbent's first choice, the last eight
characters of the ULID. When another case already holds it, both sides
quarantine the stream: the incumbent does try ten and twelve characters next,
but in a transaction the unique violation has already aborted.

The reset is the group's `replay-only`: a recovery replays every fact over the
kept rows. Evidence, responses and offers are appended, so a replay appends
them again, on both sides.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass. The incumbent applies the fact, or quarantines it when a handler or
PostgreSQL refuses it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- an array or object where the incumbent binds or renders a scalar, a string
  where it spreads or counts a list, and a remedy part of the wrong kind where
  it spreads an object;
- a required approval count stored as text, a list or an object, which the
  incumbent coerces to a number;
- remedy facts it has to sort by a time or id that is not text;
- remedy facts it has to sort by text beyond printable ASCII. The incumbent
  sorts with `localeCompare`; this port has the order of Node's default
  `en-US` collation for printable ASCII only;
- a remedy completion time in a form other than the ISO timestamps
  `toISOString` writes, which the seven-day closure time is computed from;
- a number beyond the double range (`1e400`) in a fact payload, which does not
  parse.

The support commands write none of these. The census before wiring should look
for them.

The seven days before a completed remedy's case closes are counted in UTC. The
incumbent counts them in its process's time zone; the image and chart set
none, so that is UTC too. The two would differ by an hour across a
daylight-saving change in another zone.

A quarantined stream's stored reason for a PostgreSQL rejection is this
runner's fixed text rather than PostgreSQL's message.

## Evidence and cutover

`support-request-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column of the page (times as stored
text), the realtime outbox and topic heads, the ledger and the quarantine
through:

- cases the domain's own decider writes, which cover every fact type;
- random well-formed facts, with equal times and repeated keys;
- facts with one member at a time removed or replaced;
- handback in both directions, replay, an operator's rebuild, refusals with
  their retries, the stalls, and a replay over blocked streams.

The native checkpoint is pinned through the receipts; the two sides'
checkpoints are not compared.

The target role needs SELECT, INSERT and UPDATE on `support_request_pages`
with the runner's realtime, ledger, quarantine and generation grants, which
the test's setup lists.

The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. The deadline jobs and the support queue read this page,
so a native stall or handback lag delays reminders, automatic closure and
return refund releases, and the check for an open case on the same order misses
one that is not applied yet.

The group is `requiredDuringBootstrap` in `context.json`, so once it is
enabled natively the deploy bootstrap's TypeScript seed drain still writes it
under the group lease. The cutover has to account for that drain until
bootstrap runs the native pass.

## The deadline sweep

`postgres::deadlines::run_deadlines` is one leased pass of
`platform-operations.support-request-deadline-sweep`, claimed at the
interval the worker configures. It serves the incumbent's seven lists over
`support_request_pages` in the incumbent's order, and reads each just before its
turn:

1. a seller who let the response deadline pass gets the flow's default
   resolution, or support's review where the flow has no default that is safe
   without a person or the domain refuses it. Its refund is described below;
2. a seller halfway to the deadline is reminded;
3. support is reminded in the last quarter of its review window;
4. any other overdue case goes to support;
5. a decision closes once its seven days have passed;
6. a return the carrier has delivered, by its row in
   `support_return_label_sources`, starts its inspection window of 120 hours:
   at the delivery, or now when that was more than 24 hours ago;
7. a delivered return's refund is released once its inspection window has, unless
   the seller disputed the return or support has decided it.

A pass serves at most a hundred cases of a list. After a full page the list's place, the
time and the id of the last case served, is kept in `support_sweep_positions`, and the next
pass goes on behind it. At the end of the list it starts from the front again. So cases that
are due and cannot move never keep the others from their turn. The incumbent keeps its places
there under the same names, so a sweep that changes runtime goes on where the other one
stopped.

A case with an error is named in `failed` and holds up no other. One that somebody else moved
between its read and its append is left for the next pass. A pass in which every case it
looked at failed is not recorded as completed, as the incumbent's job then fails.

While a dispute of the payment holds an order that was not sent, the seller's time to answer
stands still. `src/clock.rs` holds the incumbent's statement for it, which the lists of
silent sellers, late answers and reminders use. A case then falls due later by as long as the
dispute lasted, and not at all while it is open or once it was lost. The lists keep the order
of the stored times.

The last two lists leave a case with a remedy alone, and one whose remedy support is
still deciding on: its refund goes with the remedy.

A default resolution that refunds gives back what the buyer paid for the order,
its share of the checkout fee included, when every item is affected or the case
names none. For some of the items, and for a return because the buyer changed their
mind, it gives back those items and their share of the sales tax. It is never more
than what is left to refund, and where nothing is left the case goes to support. The
amounts come from `support_order_refund_sources` and `support_order_refund_payments`, which the
TypeScript group `support-order-refund-source-projection` writes:

- while that group's rows can miss an amount, or the order's or its payment's
  stream is blocked there, the case is left for the next pass and the sweep goes on;
- an order whose own events are too old to state its amounts is refunded its
  affected lines, or its total when the case names none.

Each step folds the case's whole stream, decides again
(`src/deadlines.rs`), and appends at the version it read. A case that has
moved past its step is left alone. The unit tests pin the flow table to
`flow-catalog.ts`, the lists to `queries.ts`, the read of an order's amounts to
`order-refund.ts`, and the commands, their helpers, the fold and the sweep to their
source text.

It differs from the incumbent in these ways:

- a pass starts no case once half of its 60 seconds have gone. What is left
  waits for the next interval: its list goes on behind the last case that was
  served, and the later lists wait whole. The incumbent serves all seven lists
  every pass;
- every case that failed is named, where the incumbent names the first ten;
- of a stored remedy only its id and its completion are read, and of a
  proposal, approval, correction, effect or waiver what changes the proposal's
  status. The incumbent folds the remedy's effects too, so a case with a
  malformed one can fail there and not here;
- a case with one of the shapes this port refuses above fails;
- a stored resolution whose finding is not text leaves the case alone, where
  the case fails on the incumbent's side;
- the seven days, and a return's 24 and 120 hours, are counted in UTC, as above.

`support-request-deadline-sweep-native-runner-parity.db.test.ts` compares the
appended events, stream heads, row counts, places, schedules, the number of cases looked at
and the ones that failed with the worker's own runner over the same stored facts. Among
them are more stuck cases than a page before one that can move, times that differ in
microseconds or not at all, and cases that cannot be read.

The target role needs SELECT on `support_request_pages`,
`support_payment_dispute_sources`, `support_order_sources`, `support_shipment_sources`,
`support_return_label_sources`, `support_order_refund_sources`,
`support_order_refund_payments`, `event_projection_group_generations`,
`event_subscription_checkpoints`, `event_subscription_applications`,
`event_projection_recovery_markers` and `event_projection_blocked_streams`,
SELECT and INSERT on `event_store_events`, SELECT, INSERT and UPDATE on
`event_store_streams` and the events sequence, and SELECT, INSERT, UPDATE and
DELETE on `support_sweep_positions`. The control role needs the lease tables
and `platform_scheduled_runners`.

Before a cutover, time the seven lists against the job's 15 second statement
limit, check that a full pass fits in 30 seconds, and confirm that both
runtimes' roles share a `DateStyle`: the places are kept from the lists'
rendered text.
