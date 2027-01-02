# Payment dispute report runner

Payments reports each step of a dispute as `payments.payment-disputed`. Three contexts
keep what they need of it, each in a projection group of its own with Payments as its one
source. This crate is those three groups, which both environments list:

| Host name | Group | Context | Table |
| --- | --- | --- | --- |
| `dispute-holds` | `fulfillment-payment-dispute-source-projection` | Fulfillment | `fulfillment_payment_dispute_holds`, a row for each dispute |
| `dispute-orders` | `ordering-order-payment-dispute-projection` | Ordering | `ordering_order_payment_disputes`, a row for each order of a dispute |
| `dispute-support` | `support-payment-dispute-source-projection` | Platform Operations | `support_payment_dispute_sources`, a row for each order of a dispute |

`Group` selects one. Marketplace's copy is written by its seller metrics runner, which takes
`Report` and `SELLER_METRICS_SQL` from here, because a seller's figures change in the same
transaction. Notifications' group, which tells the sellers, is in its source facts runner.

## What a report means

1. The lifecycle state counts over the provider's message. `won` and `warning_closed` are won,
   `lost` is lost, a message that starts with `warning_` is an inquiry and anything else is an
   open dispute.
2. An inquiry holds no order, so it has no time of dispute, also once it is closed.
3. A dispute without an id of its own is `<payment>-dispute`.
4. Reports can come in any order. The newest counts; of two with the same time an outcome does,
   and then the dispute before its inquiry. The earliest report says when the dispute began.

Each fact is one upsert that gives the same row however often it is applied. The groups are
`replay-only`: a recovery or an operator's rebuild applies the reports again over the kept rows.

## What stalls a group

A payload that is no object, `orderIds` that is no list of texts, a report with neither a dispute
nor a payment id, or a member of another type than the event has. The group stops there without
writing and goes on in TypeScript after a handback. Payments writes none of these.

PostgreSQL refuses a time it cannot read and a report without one. Such a report quarantines its
stream, and an operator can retry it.

## Database access

A group's login needs `SELECT, INSERT, UPDATE` on its table, besides what every group needs on the
projection runtime's tables. It reads Payments' events only.

## Evidence and cutover

`deployables/platform-worker/__tests__/payment-dispute-report-native-runner-parity.db.test.ts`
compares every column of the three tables, the ledger and the quarantine with the TypeScript groups:
disputes and inquiries to each end, reports out of order and at the same time, a handover in both
directions, a lost marker, an operator's rebuild, refused reports and their retry. The crate tests pin
the TypeScript of each projection.

Staging and production list the groups. Before another environment does, run the census of the runbook for each and confirm that
the group has no blocked stream and no unfinished rebuild.
