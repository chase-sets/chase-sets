# Public Presence waitlist projection runner

The opt-in `native-postgres` feature runs one leased pass of
`public-presence-waitlist-projection` (source and target Public Presence,
subscription `public-presence.waitlist-projection` version 1, revision 1,
checkpoint `public-presence-waitlist-projection:public-presence:v1`, streams
under `public-presence.waitlist-signup-`), its leased replay-only recovery and
the operator's blocked-stream retry. Its settings are checked against Public
Presence's worker-graph contract and `context.json` (whose manifest
subscription the worker builds), and its statements against the incumbent's
text. This crate has no worker selection, grant, readiness, wake or serving
change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the one statement of the incumbent
`buildWaitlistProjectionHandlers`:

- Recorded and updated upsert the signup, keeping its referral attribution
  and admission, with the default empty cohort quality when the fact has none.
  A signup without its own `recordedAt` (or `updatedAt`) records the time
  it is applied, as the incumbent's `new Date().toISOString()` does.
- Cohort quality, admission and referral code updates touch an existing
  signup only. A referral code applies only while the signup has none or the
  same one, and keeps `updated_at` monotonic.

Every bind is what node-postgres sends: SQL NULL for null or undefined, a
string as itself, a number or boolean as its `JSON.stringify` text,
and `JSON.stringify` text into the two jsonb columns. Reading a member of an
absent or null `source` or `cohortQuality` throws and quarantines the
stream, as do PostgreSQL's rejections (a taken email, a NULL required column,
wave 4, 31 February). The plan is `plan` in `src/lib.rs`; the write runs in
`src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares: a replay
converges on the same rows, apart from the apply time of a signup without its
own time, which each replay records again on both sides.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one.

## Evidence and cutover

`waitlist-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same
stored facts. It compares the table, the checkpoint, the ledger and
quarantine through signups, profile updates, cohort quality, admission and
referral codes, a legacy signup without a time, text binds of numbers and
booleans, the stream prefix and type filters, handback in both directions,
replay in place, operator rebuild, seven throws and rejections with their
retries, and a replay that stops on blocked streams. It also covers the time
before the first checkpoint save for the shared runner: a new database, a zero
checkpoint handed over, a stopped worker, and a database crash in a pass or a
rebuild. The cutover needs the runbook's readiness fingerprint and handback rehearsal like any other group.
