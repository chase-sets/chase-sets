# Marketplace managed offer projection runner

The opt-in `native-postgres` feature runs one leased pass of
`marketplace-managed-offer-projection` (source and target Marketplace,
subscription `marketplace.marketplace-managed-offer-projection` version 1, revision 2,
checkpoint `marketplace-managed-offer-projection:marketplace:v1`), its
leased truncating recovery and the operator's blocked-stream retry. Its settings
are checked against Marketplace's worker-graph contract and `context.json`,
and its statements and binds against the incumbent's text. This crate has no
worker selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the four facts becomes the statement of the
incumbent `buildManagedOfferProjectionHandlers`, in the pass's transaction, over
the passthrough payload:

1. `marketplace.offer.work-requested`, `-claimed` and `-progressed` upsert the
   work page. Its product stays the one it was requested for, and a missing or
   null `kind` is `reaction`.
2. `marketplace.offer.managed-evaluated` upserts the offer's latest evaluation
   with its evidence as `JSON.stringify`'s text. The page keeps the policy the
   offer was first evaluated under, as the incumbent's update does.
3. Each statement carries the incumbent's `last_stream_version` guard, and
   each bind is node-postgres's text: a number through `String`, a boolean as
   `true` or `false`, undefined and null as NULL. PostgreSQL parses each one
   for the placeholder type it infers, as it does for the incumbent.

The incumbent handler never throws over an object payload. Every permanent
PostgreSQL rejection (a missing or null member of either page, missing
evidence, an unparsable time) quarantines the stream on both sides and writes nothing; a
transient SQLSTATE retries. The plan is `plan` in `src/lib.rs`; the statement
runs in `src/postgres.rs`.

`context.json` resets the group at revision 2 by truncating
`marketplace_managed_offer_work` and `marketplace_managed_offer_audit`. The
recovery cursor, `marketplace_managed_offer_recovery`, is the job's own table
and is left alone. A foreign key onto either page from a table outside the
group refuses the native truncate, where the incumbent would reset the
referencing table's group with it. No such table exists today.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a bind that is an array or object other than the evidence (node-postgres sends a
  PostgreSQL array literal or `JSON.stringify` text in JavaScript's member
  order);
- a number beyond the double range (`1e400`) in a fact payload, which does
  not parse.

Marketplace writes none of these. The census before wiring should look for them.

A timestamp without a zone, or a bare date, is parsed under the session's
`TimeZone` and `DateStyle`. Neither driver sets them, so both sides use the
server and role defaults. The parity test proves equality only under shared
defaults, so the worker's native role and its TypeScript role must not differ in
`ALTER ROLE ... SET timezone` or `datestyle`.

## Evidence and cutover

`managed-offer-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column, the ledger and quarantine through
both statements, the binds, the version guards across streams, the filters,
handback in both directions, truncate and replay, operator rebuild, a
foreign-key dependent, PostgreSQL rejections with their retries, and the stalls. The native checkpoint is pinned through the receipts; the two
sides' checkpoints are not compared.

The managed offer work job picks its next work from the work page
(`integrations/managed-work.ts`) and rereads the work's stream before it
claims it, so a native stall or handback lag delays managed offers. The
recovery job reads the page to reuse unfinished work; its barrier reads the
streams. The audit page is joined into the seller offer controls
(`read-model/queries.ts`). Cut it over with the runbook's readiness
fingerprint and handback rehearsal. Both tables are UNLOGGED, so a crash or
failover empties them and the group replays from the start: through the native
recovery once an environment lists the group, and through the incumbent's own
recovery until then.
