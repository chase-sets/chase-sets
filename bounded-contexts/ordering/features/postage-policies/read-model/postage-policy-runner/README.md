# Ordering postage policy projection runner

The opt-in `native-postgres` feature runs one leased pass of
`ordering-postage-policy-projection` (source and target Ordering,
subscription `ordering.ordering-postage-policy-projection` version 1,
revision 1, checkpoint `ordering-postage-policy-projection:ordering:v1`,
streams under `ordering.`), its leased replay-only recovery and the
operator's blocked-stream retry. Its settings are checked against Ordering's
worker-graph contract, `context.json` and the postage policy runtime's
handler set, and its statements against the incumbent's text. This crate has
no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the statements of the incumbent
`buildPostagePolicyProjectionHandlers`, in its order:

- Created upserts the page (keeping its activation columns) and appends a
  `draft` history row. Revised updates the page's label, version, payload
  and dates and appends a `draft` history row, even when no page exists.
- Activated and retired read the page, update it, and append a history row
  only when the read found one, from the page as node-postgres read it: the
  payload's `JSON.stringify` text and its times as whole-millisecond
  `Date`s.

Every bind is what node-postgres sends: SQL NULL for null or undefined, a
string as itself, a number or boolean as its `JSON.stringify` text,
and the payload's `JSON.stringify` text into jsonb. Reading `policyVersion`
of an absent or null payload throws and quarantines the stream, as do
PostgreSQL's rejections (a missing version, label or actor, 31 February).
The plan is `plan` in `src/lib.rs`; the writes and the read run in
`src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows, so history rows repeat, exactly as
the incumbent's replay repeats them.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one.
- A page time outside the years 100 to 9999, or a stored number outside a
  double's range, stalls an activation or retirement rather than reproduce
  `Date` and `JSON.parse` there.

## Evidence and cutover

`postage-policy-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares both tables, the checkpoint, the ledger and
quarantine through creation, revision, activation and retirement, re-creation,
transitions and revisions of missing pages, doubles, offsets and microsecond
times read back, text binds of numbers and booleans, handback in both
directions, replay in place, operator rebuild, six throws and rejections with
their retries, and a replay that stops on blocked streams. The cutover needs
the runbook's readiness fingerprint and handback rehearsal like any other
group.
