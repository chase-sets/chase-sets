# Marketplace review account source projection runner

The opt-in `native-postgres` feature runs one leased pass of
`marketplace-review-account-source-projection` (source Identity, target
Marketplace, subscription `marketplace.review-account-source-projection`
version 1, revision 1, checkpoint
`marketplace-review-account-source-projection:identity:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Marketplace's worker-graph contract and `context.json` (whose
manifest subscription the worker builds), and its statements and slug against
the incumbent's text. This crate has no worker selection, grant, readiness,
wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Identity account fact becomes the one statement of the
incumbent `buildReviewAccountProjectionHandlers`:

- `identity.account.created` upserts the account as active with its display
  name and slug, taking the account id from the payload.
- `identity.account.profile-updated` upserts the name and slug for the
  stream's account, keeping a known status (or active for a new row).
- Suspended, reactivated and closed set the stream's account status, and
  touch an existing row only.

The slug is `createReviewAccountSlug`: Discovery's slug base of the display
name (or `marketplace`), the last 24 characters of the account id's slug base
(or `item`) and its FNV-1a hash in base 36, under Node's Unicode 17
normalization. `src/slug.rs` pins generated cases.

Every bind is a string or the fact's recorded time. A stream id outside
`identity.account-`, or a display name or created account id that is not a
string, throws in the incumbent and quarantines the stream, as do
PostgreSQL's rejections (a slug or display name the table refuses). The plan
is `plan` in `src/lib.rs`; the write runs in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares: a replay
converges on the same rows.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.

## Evidence and cutover

`review-account-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored Identity facts. It compares the table, the checkpoint, the ledger
and quarantine through account creation, profile updates (including one
before creation), status changes, Unicode slugs, the type filter, handback in
both directions, replay in place, operator rebuild, throws and rejections with
their retries, and a replay that stops on blocked streams. The group is
required during bootstrap, so its cutover needs the runbook's readiness
fingerprint, bootstrap ordering and handback rehearsal like any other group.
