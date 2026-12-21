# Settlement payout projection runner

The opt-in `native-postgres` feature runs one leased pass of
`settlement-payout-projection` (source and target Settlement, subscription
`settlement.settlement-payout-projection` version 1, revision 1, checkpoint
`settlement-payout-projection:settlement:v1`, streams under `settlement.`),
its leased truncating reset-and-replay recovery and the operator's
blocked-stream retry. Its settings are checked against Settlement's
worker-graph contract, `context.json` and the payout runtime's handler set,
and its statements against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the five payout facts becomes the statement of the
incumbent `buildPayoutProjectionHandlers`, guarded by the stored stream
version, with the values node-postgres would bind, sent as text: a string as
itself, a number or boolean through `String`, undefined and null as NULL.

- `settlement.payout.requested` upserts the page. The requested, fee and net
  amounts take the incumbent's `??` fallbacks (`amount`, `"0.00"`,
  `amount`), which keep a falsy value such as `""` or `0`. The display
  reference is `deriveDisplayReferenceOrRaw` at eight characters: the
  display prefix of a `pyo`, `ord`, `shp`, `sup` or `wad` typed id and
  the last eight characters of its upper-cased Crockford ULID, otherwise the
  payout id itself (a seed id, or a value that is not a string).
- The provider references, in-transit, completed and failed facts update an
  existing page as the incumbent does, including the failed fact's retry
  count and fifteen-minute retry time.

The plan is `plan` in `src/lib.rs`. The incumbent's handlers reach no throw
of their own; PostgreSQL's rejections (a NOT NULL, type or numeric failure)
quarantine the stream on both sides. The legacy amount trigger and the
display reference's unique index run in PostgreSQL for both.

The reset is the group's `truncate-owned-tables` over its one table, through
the shared runner's `truncate_owned_tables`; a foreign key into it from
outside the group refuses it.

## Differences from the incumbent

- A display reference collision is not retried with ten or twelve
  characters. The incumbent's retry runs in the projection transaction that
  the first unique violation (23505) aborted, so it fails with 25P02 and the
  stream is quarantined as poison on both sides; this port quarantines on the
  23505 itself. The parity test pins this case.
- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an array as a PostgreSQL array literal and an object as
  `JSON.stringify` in its jsonb key order, which this port does not
  reproduce, so the group needs a handback to pass them.

## Readers

`settlement_payout_pages` is an unlogged projection table, rebuilt from the
stored facts after a crash. Money and support paths read it, not just the
payout pages: liability reconciliation sums the in-flight payouts' net
amounts, the payout queries count failed, stale and in-transit payouts and
list a month's active payouts, and the support lookup finds payouts by
reference. A stalled or quarantined payout fact therefore holds back those
reads as well; plan a cutover with that in mind.

## Evidence and cutover

`payout-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on separate databases over the same stored facts, with Settlement's
payout schema migrations applied to both. It compares the pages, the
checkpoint, the ledger and quarantine through full and minimal requests, the
provider, in-transit, completed and failed updates, stale redeliveries,
handback in both directions, truncate and replay, operator rebuild,
PostgreSQL rejections, a display reference collision, retries and the stalls.
Before wiring, census the stored payout facts for the stalling shapes above:
one such fact stalls the group until a handback, and every later truncate and
replay over a history that holds it stops there again and needs the same
handback.
