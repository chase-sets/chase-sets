# Seller market evidence projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of Pricing's
`pricing-seller-market-evidence-projection`, which keeps the TCGplayer sales and
asks a seller's own extension read, for that seller alone. The group is revision
1 and runs its two subscriptions under
`projection-group:pricing.pricing-seller-market-evidence-projection`, in the
manifest's order:

1. Channels (order 150): evidence admitted, and a subject's evidence withdrawn
2. Identity (160): an account closed

A member with a blocked stream stops the member after it, as the incumbent's
group does. The rules are in `src/lib.rs`, and the tests pin the text of each
incumbent rule: a change to one fails here until it is ported.

## What it reads and writes

An admission names its seller by a pseudonym alone. The runner keeps nothing of
one that was captured more than 180 days ago, or whose subject was withdrawn
when it was recorded or since. It then asks Channels, in a read-only transaction
of its own, whom the pseudonym stands for, and keeps nothing where Channels
links it to no connection or has closed its account, or where that account's
closure has reached Pricing.

Otherwise it writes one row per product to `pricing_seller_market_captures`,
with the product's sales in `pricing_seller_market_sales` and its asks in
`pricing_seller_market_asks`. The capture keeps the one printing and the one
language its asks were read for, and an empty text where they are of all. One
without either is an older worker's, and its asks set no price. A capture that is
there already keeps the rows it came with. One that is new and observed the card's
asks deletes the asks the same seller read for that card, in that currency, more
than a day before it. One whose listings' coverage is `unknown` or `inconsistent`
deletes none, whatever its sales say. The captures and sales of what is deleted stay.

A withdrawal and a closure each leave a watermark, in
`pricing_seller_market_subject_withdrawals` and
`pricing_seller_market_account_erasures`, and delete the captures they cover.
Sales and asks go with their capture.

When Channels cannot be read, for whatever reason, the pass ends, the fact waits
and nothing is quarantined.

The group resets by replay alone: recovery and an operator's rebuild replay both
subscriptions and keep every row. A replayed admission is resolved as Channels
links its pseudonym at that time.

## Differences from the incumbent

- A member that is a list or an object where a row takes a text, a number, a
  flag or a time stalls the group before that fact, and so do rows that are no
  list. The ledger records the fact as transient, nothing is quarantined, and an
  operator hands the group to the incumbent. A native replay over history that
  holds such a fact stops at it again, unless something above keeps the
  admission out first.
- A capture time that is not an ISO 8601 date and time with a zone, such as a
  date alone, stalls the group in the same way.

On both sides an admission or a withdrawal without a subject quarantines its
stream. So do products that are no list, a product without its sales or
listings, an answer without rows, a closure in another stream than an account's,
and whatever a table refuses. A payload that is not an object stalls the group
before that fact.

## Evidence and cutover

`seller-market-evidence-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's group runner on separate schemas of one disposable
database. It compares every column of the five tables, the two checkpoints, the
ledger, the quarantine and the row count of every table through:

- captures of several products, answers without rows, numbers and flags in text
  columns, rounded amounts, a repeated request and a new product of an old one
- asks that a newer read replaces: more than a day old and exactly a day old, of
  another card, seller or currency, by a read whose asks were not given and one
  that has none, by one whose listings' coverage is `unknown` or `inconsistent`
  and one where only the sales' is, by a request split over two events, and an
  older read that arrives late
- evidence that is too old, of an unknown pseudonym, of one that is no UUID, of
  an account Channels or Pricing has closed, and of a withdrawn subject
- a withdrawal and a closure that delete, and an admission recorded after a
  withdrawal
- a pass that cannot read Channels
- handback in both directions, another worker's lease and two workers at once
- a pass killed between a capture and its rows, and a ledger write that fails
  after them and rolls them back
- a lost marker and an operator's rebuild over kept rows and one that is gone
- each of the stalls and quarantines above, a retry that is still blocked, and
  one that applies a corrected admission with the one deferred behind it
- a recovery that blocked streams keep from finishing

Before cutover, confirm that the group has no blocked stream, and run the native
group census. It reads Channels as a pass does, and stalls on an admission with a
member of another type or a capture time without a zone.

The target role needs these grants, beside those every group needs:

- SELECT, INSERT and DELETE on `pricing_seller_market_captures`
- INSERT on `pricing_seller_market_sales`
- SELECT, INSERT and DELETE on `pricing_seller_market_asks`
- SELECT, INSERT and UPDATE on `pricing_seller_market_subject_withdrawals` and
  `pricing_seller_market_account_erasures`

Channels' reader needs SELECT on `channel_seller_market_evidence_subjects` and
`channel_tcgplayer_seller_binding_accounts`, beside the events. A pass holds a
session on each of the two sources, the target and the control store, and one
more while it asks Channels.
