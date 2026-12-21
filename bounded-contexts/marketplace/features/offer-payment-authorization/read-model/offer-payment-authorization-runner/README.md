# Marketplace offer payment authorization projection runner

The opt-in `native-postgres` feature runs one leased pass of
`marketplace.offer-payment-authorization-projection` (source and target
Marketplace, subscription version 1, revision 1, checkpoint
`marketplace.offer-payment-authorization-projection:marketplace:v1`, streams
under `marketplace.offer-payment-authorization-`), its leased truncating
reset-and-replay recovery and the operator's blocked-stream retry. Its settings
are checked against Marketplace's worker-graph contract and `context.json`,
and its statement and binds against the incumbent's text. The host serves it as
the `offer-authorization` group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the seven stored facts (previewed, authorized, resumed,
revoked, held, payment-method-unavailable, marked-required) becomes the one
upsert of the incumbent `buildAuthorizationProjection`, with the values
node-postgres would bind, sent as text.

- The payload is parsed first, as the incumbent's `authorizationRecordSchema`
  does with zod. `src/schema.rs` is that parse: strict objects, identities of 1
  to 128 code points, safe nonnegative integers, the consent version and hash
  patterns, and the payment source discriminated by its category. The optional
  operation and preview are checked and not written. A payload zod refuses
  makes the handler throw, which quarantines the stream on both sides. A unit
  test pins the contracts and the locked zod version, so a change to either
  fails until the port is revisited.
- The buyer is the payload's `buyerAccountId`, not the stream's.
- The row's version is the fact's stream version for a preview and one more for
  every other fact, because each of those appends together with its standing
  `changed` fact, which this projection does not read. The upsert applies only
  over an earlier version.

PostgreSQL's rejections (a generation or version beyond the integer columns)
quarantine on both sides. The plan is `plan` in `src/lib.rs`; the write runs
in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over
`marketplace_offer_payment_authorizations`, through the shared runner's
`truncate_owned_tables`; a foreign key into it from outside the group refuses
it. The reconcile reaction over the same streams is a separate group that stays
on the TypeScript worker, and it does not read this table.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing. The
  incumbent's page read refuses it too.
- A stored number beyond the double range (`1e400`) becomes `Infinity` for the
  incumbent, whose schema refuses it and quarantines the stream. Here the fact
  does not parse, so the page is refused and the group stalls until a handback.

## Evidence and cutover

`offer-payment-authorization-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored facts. It compares the table, the checkpoint, the ledger
and quarantine through every fact type, the version guard, filtered facts,
handback in both directions, truncate and replay, operator rebuild, a
foreign-key dependent, boundary records decided by the incumbent's own zod and
by PostgreSQL, operator retries, and a rebuild refused for blocked streams.

Before wiring, census the stored authorization facts for the stalling shapes
above. The cutover needs the runbook's readiness fingerprint and handback
rehearsal like any other group. The buyer's offer payment settings read this
table; authorization commands replay the stream instead, so a lagging row
misreports the setting and does not change a decision. Enabling the group needs the native target role to hold
SELECT, INSERT, UPDATE and TRUNCATE on the table, as the parity test grants.
