# Postage operation jobs

The opt-in `native-postgres` feature runs the worker's scheduled job
`fulfillment.postage-label-void-reconciliation`. It follows the voids of channel order
labels that the carrier had not answered after five minutes, or had not decided after
six hours.

- A refund the carrier refuses closes the void. A real label can still be used, unless
  the seller agreed to give it up without its postage. Then its purchase is closed too,
  as a test label's is, and no money goes back. If the carrier had taken the refund
  first, the purchase is closed by then and stays closed.
- One the carrier takes closes the label's purchase and the holds of the orders it was
  combined with, so each order can have a new label.
- Once the carrier has refunded a real label, its postage goes back to the seller's
  wallet and the void is closed. What the label took from money the seller added by card
  goes back to that money. A test label cost nothing and is closed at once.

It buys no label and starts no void. A refund is only asked for after EasyPost says that
none was asked for yet, and a wallet entry is named by the label's purchase, so a pass
that ends anywhere never asks for or returns the money twice.

This crate selects nothing. A host runs the job by naming it, and names the EasyPost
account (`chase_sets_easypost::keep`) and Settlement's database before the first pass.

## Differences from the incumbent

- Voids are followed one at a time. The incumbent follows four at once.
- A pass starts no void after its first ten seconds. What it did not reach is first at
  the next interval. Until it ends, a pass holds back the other native jobs that wait on
  another service and Pricing's long jobs, and no projection.
- A stored request that lacks something the incumbent always writes is refused before
  the carrier is asked, and goes behind the others. The incumbent asks first and may
  fail later.
- An answer that cannot be read asks for no refund. The incumbent goes on to ask.
- Settlement's readers find the wallet entry at their next poll, unless another job or
  group on the host already wakes them for Settlement. The incumbent wakes them.

A pass names each void it could not settle, by operation and a short code:
`request-unreadable`, `carrier-unreachable`, `carrier-refused-<status>`,
`carrier-unreadable`, `wallet-refused`, `wallet-unavailable`, `record-refused` and
`record-unavailable`. Each is tried again: after five minutes when the carrier had not
taken the refund, and after six hours when it had.

## Evidence and cutover

`deployables/platform-worker/__tests__/native-label-void-job-parity.db.test.ts` runs the
job against the incumbent over two copies of the deployed Fulfillment and Settlement
schemas, with one stand-in for EasyPost on the same machine. It compares what each asks,
the operations and wallet facts they record, the row count of every table and the
schedule. It is the worker's test because only a deployable may use the EasyPost adapter.

The host binds Fulfillment, Settlement and the control plane. The Fulfillment role needs
SELECT and UPDATE on `fulfillment_postage_label_operations`. The Settlement role needs:

- SELECT, INSERT and UPDATE on `event_store_streams`
- SELECT and INSERT on `event_store_events`, and USAGE on its position sequence

Before the cutover, confirm that the worker's pods reach EasyPost directly, since the
host uses no proxy.
