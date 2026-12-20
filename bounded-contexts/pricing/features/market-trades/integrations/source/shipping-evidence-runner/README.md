# Pricing shipping evidence projection runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of the
`pricing-shipping-evidence-projection` group (target Pricing, revision 1): its
Ordering subscription (`ordering.order.created` and `.cancelled`, checkpoint
`pricing-shipping-evidence-projection:ordering:v1`, manifest order 120), its
Payments subscription (captures, refunds and disputes, checkpoint `...:payments:v1`,
order 130) and its Fulfillment subscription (shipment, package and label facts,
checkpoint `...:fulfillment:v1`, order 140), all under the group lease
`projection-group:pricing.pricing-shipping-evidence-projection` on the shared
runner's `run_group_fenced`, `recover_group_fenced` and `retry_group_fenced`.
Its settings are checked against Pricing's worker-graph contract and
`context.json`, and its handlers and `tryMoneyToCents` against the incumbent's
text. This crate has no worker selection, grant, readiness, wake, session or
serving change.

Each fact becomes the statements of the incumbent `shippingEvidenceHandlers`:
one `record` insert into `pricing_shipping_evidence` per subject, keyed by the
subject and the event id and ignored on conflict. The fact column is the
`JSON.stringify` text of the incumbent's object literal, with undefined members
left out:

- An order with a truthy seller and at least one line records its seller, its
  subtotal and buyer shipping in cents (`tryMoneyToCents`, -1 when unreadable)
  and its line count; a cancelled order is excluded.
- A capture records, for each distinct order with exactly one matching seller
  payout on a Stripe capture, the payout's seller, the upper-cased currency and
  the payout's shipping in cents. Refunds and disputes exclude each listed
  order in turn.
- A shipment records its seller, id, the single package's id when the plan
  holds exactly one, and each line's id and quantity. A package count, a
  cancellation and a voided label (with the stream version) record against the
  shipment.
- A label in production mode with an amount and currency records the hex
  SHA-256 of its trimmed provider label id, the amount as given and the
  upper-cased currency; a settled label refund records the same key and
  whether it was refunded. Anything else is excluded.

The incumbent throws, which quarantines the stream, where JavaScript would: a
member without `trim`, `toUpperCase`, `filter` or `map`, a value that is not
iterable, or a property read of null. A throw after an earlier `record` in the
same fact discards that write with the fact, so the plan finds every throw
before it runs anything. PostgreSQL's rejections (a null subject) quarantine
on both sides. The plan is `plan` in `src/lib.rs`; the statements run in
`src/postgres.rs`.

## Differences from the incumbent

- Recovery is the incumbent's `replay-only` `rebuildProjectionGroup` over all
  three subscriptions: a lost marker on any member, a stale revision or an
  operator's rebuild starts one rebuilding generation and clears every
  checkpoint, ledger and marker; replay rounds run Ordering, Payments, then
  Fulfillment until a round finds all caught up, and settle once no member has
  a blocked stream. A blocked stream, or a stalling shape the incumbent applied
  on handback, leaves the rebuild unfinished.
- A payload that is not an object stalls the member without writing, as the
  incumbent's page read refuses it itself.
- Untyped members read as JavaScript reads them: any truthy seller is
  recorded as it is; `length` is an array's, a string's UTF-16 length or an
  object's own member; `new Set` and `for...of` iterate a string's code points
  and keep values by SameValueZero; a payout matches its order by `===`;
  `packages[0]` is an array's element, a one-unit string or an object's `0`
  member; and a subject binds as node-postgres's `prepareValue` writes it (an
  array literal, or an object's `JSON.stringify` with array-index keys first).
- These stall the member rather than model JavaScript further: a currency
  outside ASCII (`toUpperCase`'s full case mapping) and a stream version
  beyond JavaScript's safe integers. None of the sources writes these.

## Evidence and cutover

`pricing-shipping-evidence-native-runner-parity.db.test.ts` runs the example
binary against the incumbent's group runner on separate schemas of one
disposable database, with each source's facts in its own schema and role at
positions that do not overlap. It compares every column (the fact as jsonb
renders it), all three checkpoints, the ledger and quarantine through:

- every fact kind, padded and unreadable money, a falsy seller, no lines,
  repeated, unpaid, doubly paid and non-Stripe captures, number order ids,
  one-package and odd shipment plans, production, test and object label amounts
  and settled and pending label refunds
- untyped shapes: a numeric seller, string lines and refund ids, mixed capture
  ids, array and object subjects, and string and object plan packages
- handback in both directions
- PostgreSQL's rejection and the incumbent's throws on each member, deferred
  later facts, a rejection after an earlier write of the same fact, and blocked
  streams halting the later members
- a Payments stall after Ordering committed its page
- recovery: a lost marker, an operator rebuild, member retries and a reset with
  blocked streams that leaves both rebuilds unfinished

The group is not required during bootstrap. Its cutover still needs the
runbook's readiness fingerprint and handback rehearsal, and a census of stored
facts for the stalling shapes above.