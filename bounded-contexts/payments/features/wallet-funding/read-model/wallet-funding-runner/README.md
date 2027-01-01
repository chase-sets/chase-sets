# Payments wallet funding projection runner

The opt-in `native-postgres` feature runs one leased pass of
`payments-wallet-funding-projection` (source and target Payments,
subscription `payments.payments-wallet-funding-projection` version 1,
revision 1, checkpoint `payments-wallet-funding-projection:payments:v1`), its
leased truncating reset and replay and the operator's blocked-stream retry.
Its settings are checked against Payments' worker-graph contract and
`context.json`, and its handler, fold and helpers against the incumbent's
text. This crate has no worker selection, grant, readiness, wake, session or
serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the thirteen `payments.wallet-funding-*` facts becomes
the incumbent `buildWalletFundingProjectionHandlers`' work, in the pass's
transaction:

1. The funding id is the stream id after `payments.wallet-funding-`, sliced
   in UTF-16 units as JavaScript does.
2. The handler reads the stored page. A fact at or behind its
   `last_stream_version` is passed over before anything else.
3. The fact is folded into the stored state (or `initialWalletFundingState`)
   by `evolveWalletFunding` over the passthrough payload, with JavaScript's
   semantics: object spreads, `undefined` members dropped from the stored
   JSON, strict equality, truthiness, computed property keys,
   `Object.values`, `refundAttentionKey`'s `JSON.stringify` and
   `addMoney` and `subtractMoney` from `contracts/primitives/money.ts`. An
   operator's acknowledgement of a recorded matter is kept once, on its entry.
   A failed bank debit keeps its reason and time until it is authorized again.
4. A state with no truthy quote or status throws.
5. The guarded upsert binds the funding id, the quote's account, the provider
   reference, the status, the state as `JSON.stringify` text and the stream
   version, as node-postgres sends them.

Every throw in the fold (a `TypeError` from a null spread target or
`Object.values(null)`, `.some` of a value that is not an array, a malformed
attention entry, an amount that is not a two-place decimal string at most
9999999999.99, a sum or difference beyond it) and every permanent PostgreSQL rejection (a
quote with no account) quarantines the stream on both sides and writes
nothing. A transient SQLSTATE retries, as the incumbent's does. The plan is
`plan` in `src/lib.rs`; the read and write run in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over its one table, through
the shared runner's `truncate_owned_tables`; a foreign key into it from
outside the group refuses it.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a refund or dispute id that is an array or object (JavaScript's property
  key for it is its string conversion);
- refunds or disputes stored as an array or string (JavaScript spreads their
  indices);
- a stored state that is not an object or null;
- a bind that is an array or object (node-postgres sends a PostgreSQL array
  literal or `JSON.stringify` text in JavaScript's member order);
- a stream id whose slice splits a surrogate pair;
- a number beyond the double range (`1e400`) in a stored state or a fact
  payload, which does not parse.

Payments writes none of these. The census before wiring should look for them.

## Evidence and cutover

`wallet-funding-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column but `updated_at`, the ledger and
quarantine through every fold branch, property keys, binds,
the stream slice and filters, handback in both directions, truncate and
replay, operator rebuild, a foreign-key dependent, the handler's throws and
PostgreSQL rejections with their retries, and the stalls. The native
checkpoint is pinned through the receipts; the two sides' checkpoints are not
compared.

The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. Three reads depend on this table, so a native
stall or handback lag delays them:

- `fundingIdForProcessorReference` (`read-model/queries.ts`) is the webhook
  fallback for a webhook with no `wfp_` id; with no page the webhook is not
  handled;
- `reconcile` (`api/runtime.ts`) chooses its candidates from page state, so a
  stale page can hide a funding with a pending refund;
- `listWalletFundings` (`read-model/queries.ts`) lists an account's
  fundings.

The table is UNLOGGED (`support/runtime-support/unlogged-projection-migrations.ts`),
so a crash or failover empties it and the group recovers by truncate and
replay: through the native recovery once an environment lists
`wallet-funding`, and through the incumbent's own recovery until then.