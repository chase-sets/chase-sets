# Discovery offer-standing projection runner

The opt-in `native-postgres` feature runs one leased pass of
`discovery.offer-standing-projection` (source Marketplace, target Discovery,
subscription version 1, revision 1, checkpoint
`discovery.offer-standing-projection:marketplace:v1`) over the two
`marketplace.seller-listing-availability` offer facts. Its settings are
checked against the Discovery worker-graph contract. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact runs the incumbent's statements from
[`offer-standing-native`](../offer-standing-native), verbatim and in their
order: the standing upsert, the submitted-offer page (100 at a time) and each
offer's row, then one realtime offer patch per changed offer. Each of these
statements is prepared and refused unless PostgreSQL infers the parameter
types the incumbent binds; the realtime writer's statements rely on the
driver's type check instead. Offer rows are rendered as node-postgres renders them, and
patches go through the shared realtime outbox writer, which ports
`recordRealtimeProjectionPatch`: topic normalization and policy, patch limits,
the append lock, the outbox, topic and head rows, the 24-hour expiry and the
`realtime_projection_patch` wake hint.

## Differences from the incumbent

- There is no native recovery. The incumbent resets this group by truncating
  its table, and that stays the reset path.
- Stored outbox payloads hold the same JSON value and byte length, but object
  keys may be in a different order. `readRealtimePatches` passes the stored
  text through, so a client can see the different key order, though not a
  different value. The wake hint text matches the incumbent's byte for byte,
  apart from `emittedAt`.
- A fact or row this port does not decode (for example an availability fact
  without `accountId`) stalls the group without writing. The incumbent writes
  standing for the account `undefined`; it applies the fact on handback, and
  the native runner resumes after it.
- A patch that fails topic or size validation quarantines the stream on both
  sides, with the same operator retry results.
- The 5-second statement and 40-second pass limits match the other native
  runners.

## Evidence boundary

Unit tests check the settings against the contract and the shared writers'
serialization, row rendering and topic rules. They do not establish database
parity. The opt-in
[`offer-standing-native-runner-parity.db.test.ts`](../offer-standing-native-runner-parity.db.test.ts)
runs the native runner against the real TypeScript handler and compares
standing, outbox rows (by identity, payload as `jsonb` and payload bytes),
topic rows, heads, the ledger, quarantine and the distinct wake hints. It
covers transitions with paging past 100 offers, every offer row shape, stale
and empty buyers, handback in both directions, a fact the port does not decode
with its handback, and an invalid topic that quarantines on both sides with
operator retries.

Use only a fresh disposable PG18 cluster. Set `DISCOVERY_STANDING_RUNNER_URL`
to a literal 127.0.0.1 nondefault port, with database and disposable
superuser owner both `standing_runner_parity` and an independent 64-hex
password. Set the database comment externally to `standing-runner-parity:`
followed by the fresh 64-hex `DISCOVERY_STANDING_RUNNER_MARKER`. Set
`DISCOVERY_STANDING_RUNNER_BINARY` to the absolute path of the
`offer_standing_runner_parity` example built with `native-postgres`. Destroy
the cluster afterward. This does not prove managed authority or live cutover.

## Before cutover

- Census stored availability facts for a missing or non-string `accountId`;
  each one would stall the native group.
- Census stored offer timestamps outside the years 100 to 9999, which the row
  renderer refuses; the native group stalls on them.
- The offer row is `offer.*`. A migration that adds a column of a type the
  renderer does not cover (such as `numeric` or `date`) stalls the group, so it
  must extend the renderer first.

The read-only [Discovery Offer Standing Decode Census](../../../../../.github/workflows/discovery-offer-standing-decode-census.yml)
(`pnpm run ops discovery:offer-standing-decode-census`) answers all three: it
runs each stored availability fact through this runner's decoder, and counts
the submitted offer rows a standing change can load whose timestamps the
renderer refuses, plus any offer-row column the renderer or the patch builder
cannot read. It also counts stream versions past the integer range the runner
binds. Only counts and column names leave the run.
