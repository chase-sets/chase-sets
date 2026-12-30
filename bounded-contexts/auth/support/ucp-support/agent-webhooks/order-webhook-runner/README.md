# Agent order webhook projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of Auth's
`auth-agent-order-webhook-projection`, which queues an order update for each
agent platform a buyer has linked. The worker's dispatcher signs and sends what
is queued. The group is revision 1 and runs its three subscriptions under
`projection-group:auth.auth-agent-order-webhook-projection`, in the manifest's
order:

1. Ordering (order 40): an order created or cancelled
2. Fulfillment (50): a shipment dispatched or delivered
3. Payments (60): a refund issued, which may name several orders

A member with a blocked stream stops the members after it, as the incumbent's
group does. The rules are in `src/lib.rs`, and the tests pin the text of each
incumbent rule: a change to one fails here until it is ported.

## What it reads and writes

Auth's own client table says which platforms have a callback and a signing
secret. While none has both, a fact is applied without reading anything else.
Otherwise a fact reads, each in a read-only transaction of its own:

- from Fulfillment, the order of a dispatch that names its shipment alone
- from Ordering, the buyer of each order the fact names without a buyer
- from Identity, the buyer's active grants with the scope
  `dev.ucp.shopping.order:read`

The order and the buyer are those the first event of the shipment's or the
order's own stream names, which is stored before anything can happen to it. A
stream that is not there, begins with another event or does not name one in text
has no answer, and the fact is applied without a delivery.

It then inserts one delivery per platform, fact and order into
`identity_agent_webhook_deliveries`, which names every one of those grants. A
delivery that is there already stays as it is, whatever became of it. An order
without a buyer, a buyer without such a grant and a platform with more than 500
grants of one buyer get none.

When Fulfillment, Ordering or Identity cannot be read, the pass ends, the fact
waits and nothing is quarantined.

The group is `append-only-no-reset`: recovery and an operator's rebuild replay
all three subscriptions and keep every delivery. A replayed fact finds the same
buyer, and the grants as they are at that time.

## Differences from the incumbent

- The incumbent holds a share lock on the grants while it inserts. This runner
  reads them without one. On both sides a grant can be revoked before the fact
  commits. The dispatcher holds such a lock while it sends, and fails a delivery
  none of whose grants is active without sending it.
- One fact's deliveries are queued in the order of the platforms' ids. The
  incumbent's order is the one PostgreSQL returns.
- An order or buyer id that is a number, a list or an object stalls the group
  before that fact, and so does a value other than a text in a member the
  update carries, once somebody is to be told. The ledger records the fact as
  transient, nothing is quarantined, and an operator hands the group to the
  incumbent, which puts the value into the update. A native replay over history
  that holds such a fact stops at it again.

On both sides a refund whose orders are not a list quarantines its stream, and a
payload that is not an object stalls the group before that fact.

## Evidence and cutover

`order-webhook-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's group runner on separate schemas of one disposable database. It
compares every column of the deliveries except their sequence-assigned
`outbox_id` (the clock's times are checked for agreement), the three
checkpoints, the ledger, the quarantine and the row count of every table
through:

- each branch of the mapping, with whom each fact tells: named and looked up
  buyers, orders and shipments that are unknown, begin with another event or name
  nobody, revoked grants and grants of another scope, two grants to one platform
  and more than 500, and platforms without a callback or a secret
- a pass while no platform can be told, one of each runtime that cannot read
  Ordering or Fulfillment, and one that needs no answer from Ordering
- handback in both directions, another worker's lease and two workers at once
- a pass killed between two deliveries of one fact, and a ledger write that
  fails after the deliveries and rolls them back
- a lost marker and an operator's rebuild over deliveries that were sent, failed
  or are being sent, and one that is gone
- each of the stalls and quarantines above, a retry that is still blocked and one
  that applies a corrected refund with the refund deferred behind it
- a recovery that blocked streams keep from finishing

Before cutover, confirm that the group has no blocked stream, and census the
stored events for ids and update members that are not texts. The native group
census does not find those: its empty target has no platform to tell.

The target role needs these grants, beside those every group needs:

- SELECT on `identity_ucp_oauth_clients`
- SELECT and INSERT on `identity_agent_webhook_deliveries`
- USAGE on `identity_agent_webhook_deliveries_outbox_id_seq`

Ordering's and Fulfillment's readers need SELECT on `event_store_events`, which
they read as sources too, and Identity's on
`identity_linked_platform_authorizations`. A pass holds a session on each of the
three sources, the target and the control store, and one more while it reads
Fulfillment, Ordering or Identity, one of them at a time.
