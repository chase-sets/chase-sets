# Marketplace seller metrics source projection runner

The opt-in `native-postgres` feature runs one leased pass, the leased
replay-only recovery and the operator's blocked-stream retry of each of the
four Marketplace seller-metrics source groups (target Marketplace, revision 1):

| Group | Source | Subscription version | Checkpoint |
| --- | --- | --- | --- |
| `marketplace-seller-metrics-order-source-projection` | Ordering | 1 | `...:ordering:v1` |
| `marketplace-seller-metrics-shipment-source-projection` | Fulfillment | 1 | `...:fulfillment:v1` |
| `marketplace-seller-metrics-support-source-projection` | Platform Operations | 2 | `...:platform-operations:v2` |
| `marketplace-seller-metrics-payment-dispute-source-projection` | Payments | 1 | `...:payments:v1` |

`Group` selects one. This crate has no worker selection, grant, readiness,
wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the statement of the incumbent
`buildSellerMetrics*SourceProjectionHandlers`, with the values node-postgres
binds, then `refreshSellerBehavioralMetrics` where the incumbent calls it:

- `ordering.order.created` upserts the order source at the recorded time and
  refreshes the payload's seller at that time.
- Readiness, cancellation and dispatch update an existing source row and
  refresh the seller it returns at the payload's time; a missing row updates
  nothing and refreshes nothing.
- `fulfillment.shipment.created` upserts the shipment source only.
- `support.support-request.resolved` upserts the request source, keeping only
  a known responsibility, and refreshes the payload's seller at the
  resolution time.
- `payments.payment-disputed` upserts a row for each order of the dispute, as
  Payments' `dispute-report-runner` reads it, and refreshes the sellers of those
  orders that have a summary already, in the order of their ids, at the time of the
  report or of the summary, whichever is later.

The refresh resolves `marketplace.seller-behavioral-metrics` from the active
policy documents, reads the three counts and upserts the summary.
`to_fixed_4` reproduces `toFixed(4)`, including its round-up on exact ties
(1/32 is `0.0313`), and the double-count guard throws as the incumbent's does.

The counts read `marketplace_seller_metrics_payment_disputes`, so the login of each group
needs SELECT on it, and that of the dispute group INSERT and UPDATE as well. The time to send an
order starts again when the last dispute before it left was won. A cancellation while a
dispute held the order does not count against its seller.

A missing or null `resolution` throws, as does an invalid winning policy
value. Both quarantine the stream, as do PostgreSQL's rejections of a NULL
seller or time or a time it cannot parse. The plan is `plan` and `summary`
in `src/lib.rs`, the policy window in `src/policy.rs`, and the writes in
`src/postgres.rs`.

The groups' resets are replay-only, as `context.json` declares. Each group's
recompute rewrites the shared summary pages, so a replay converges on the
summaries the last applied fact computed, as the incumbent's replay does.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member that is an array or object (which node-postgres sends as an array
  literal or JSON text) stalls the group.
- The incumbent resolves the policy through a per-process cache that may
  serve a candidate set up to one second old. This port reads the active
  documents in the group's transaction.
- When an active policy document exists, the refresh time must be an ISO
  date-time with seconds and an offset that V8 parses without normalizing,
  and the document's window must fall in years 100 to 9999. Otherwise the
  group stalls rather than guess `Date.parse`.
- A winning value whose integer fields are strings or arrays (which
  `Number()` coerces) stalls the group. Numbers, booleans and null coerce as
  `Number()` does.

## Evidence and cutover

`seller-metrics-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts, applying the four groups in the same order on each side.
It compares the five tables, the ledgers and quarantine through the launch
policy, an active policy that coerces a boolean, missing rows, responsibility
filtering, handback in both directions, replay in place (including the
support group's version 2 key), operator rebuild, throws, rejections and an
invalid policy window with their retries, and a replay that stops on blocked
streams. A cutover needs the runbook's readiness fingerprint, a read-only
census of the stored facts and policy documents against the stall cases
above, and handback rehearsal like any other group. The groups share
the summary pages. The host serves the first three as `metrics-orders`,
`metrics-ships` and `metrics-support`, which production lists, and the last as
`metrics-disputes`, which both environments list. Each takes its own turn on the
Marketplace database, so the last can follow by itself.