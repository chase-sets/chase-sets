# Pricing economics overrides projection runner

The opt-in `native-postgres` feature runs one leased pass of
`pricing-economics-overrides-projection` (source and target Pricing,
subscription `pricing.pricing-economics-overrides-projection` version 1,
revision 1, checkpoint `pricing-economics-overrides-projection:pricing:v1`,
streams under `pricing.`), its leased replay-only recovery and the
operator's blocked-stream retry. Its settings are checked against Pricing's
worker-graph contract, `context.json` and the economics runtime's handler
set, and its statement against the incumbent's text. This crate has no
worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each set or cleared fact becomes the one upsert of the
incumbent `buildEconomicsOverrideProjectionHandlers`, keyed by account,
scope, currency and fact name. It writes nothing when any fact on the same
account, scope and currency already carries the same or a later stream
version, and updates only an older row.

Before writing, the port makes the incumbent's checks in its order, and each
failure throws and quarantines the stream: a safe stream version of at least
1, exactly the six payload members, a non-empty trimmed account, a
`native-marketplace` or `channel-connection:<id>` scope, a lower-case
three-letter currency, a known fact name, null for a clear, the fact's value
rules for a set (whole bps 0 to 10000, canonical money in the override's
currency, a nullable cap, a signed discount, non-negative days, any finite
hurdle) and an RFC 3339 instant as V8's `Date.parse` accepts it. A set binds
the value's `JSON.stringify` text into jsonb and its time as `set_at`; a
clear binds NULL and its time as `cleared_at`. PostgreSQL's rejections (31
February, which V8 accepts) quarantine the stream on both sides. The plan is
`plan` in `src/lib.rs`; the write runs in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares: the stream
version guards make a replay in order converge over the kept rows.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself. Every other value is a string,
  number or null the port binds as node-postgres does, so no fact stalls on a
  bind.

## Evidence and cutover

`economics-override-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares the table, the checkpoint, the ledger and
quarantine through sets and clears, money, null, edge and fractional values,
offsets and fractions in times, the stream watermark across streams,
handback in both directions, replay in place, operator rebuild, fifteen
throws and rejections with their retries, and a replay that stops on blocked
streams. The cutover needs the runbook's readiness fingerprint and handback
rehearsal like any other group.
