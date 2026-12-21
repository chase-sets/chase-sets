# Public doc review queue projection runner

The opt-in `native-postgres` feature runs one leased pass of
`public-doc-review-queue-projection` (target Platform Operations, subscription
`platform-operations.public-doc-review-queue-projection` version 1, revision
1) over both of its members under the group lease
`projection-group:platform-operations.public-doc-review-queue-projection`:

1. Commercial Terms (order 56, checkpoint
   `public-doc-review-queue-projection:commercial-terms:v1`):
   `platform-policy.document.revised`.
2. Platform Operations (order 57, checkpoint
   `public-doc-review-queue-projection:platform-operations:v1`):
   `platform-operations.public-doc-article-review.confirmed`.

It also runs the group's replay-only reset-and-replay recovery over both
subscriptions and the operator's blocked-stream retry on either member. Its
settings are checked against Platform Operations' worker-graph contract and
`context.json`, and its handlers against the incumbent's text. This crate has
no worker selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the statements of the incumbent
`buildCommercialTermsPublicDocReviewProjectionHandlers` or
`buildPlatformOperationsPublicDocReviewProjectionHandlers` in
`../projection.ts`:

- A policy revision upserts one `needs-review` page per help article whose
  `citedPolicies` holds the revised `policyKey` by `===`, in the citation
  list's order, stamped with the stored fact's id and time. A key that no
  article cites, or that is not a string, writes nothing.
- A review confirmation marks the named page `confirmed` when it still names
  the same policy revision event.

Values are bound as node-postgres's `prepareValue` sends them: NULL for null or
undefined, a string as itself, a number or boolean as its text, an array as
the literal `arrayString` writes, and an object as its `JSON.stringify` text
with array-index keys first. PostgreSQL's rejections (a missing document id, a
confirmation time that is not a time) quarantine the stream on both sides. A
confirmation without a time confirms a matching page with a NULL
`reviewed_at` on both sides. The plan is `plan` in `src/lib.rs`; the statements
run in `src/postgres.rs`.

The citation list is `publicHelpArticlePolicyCitations` in
`contracts/public-docs/generated/help-article-policy-citations.ts`, the
generated contract the incumbent imports. The help article generator
(`compile:help-articles`) writes the same bytes to
`src/help-article-policy-citations.txt`, and `src/citations.rs` compiles that
mirror in and reads its literal, so a regenerated list ships with the next build
for both runners and the host image reads nothing outside this crate.
`doc-review-citation-mirror.test.ts` (Platform Operations' unit tests), the
generator's `--check` and a crate test each fail if the mirror drifts. The reader accepts only the generator's shape: arrays,
objects with exactly the five known fields, and single- or double-quoted
strings with JSON's escapes. `\u` escapes are read as UTF-16 code units, so
surrogate pairs decode to their character. A lone surrogate becomes U+FFFD, as
Node's UTF-8 encoding sends it; a cited policy containing one is dropped,
because no stored `policyKey` can equal it. An image that hosts this runner
must include that file in its build context.

## Differences from the incumbent

- A payload that is not an object stalls the member without writing, as the
  incumbent's page read refuses it itself.
- A citation list the reader refuses stalls the Commercial Terms member
  rather than flag a different set of articles. The crate's tests read the
  committed list in full.

## Evidence and cutover

`public-doc-review-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's group runner on separate schemas of one disposable
database, with each source's facts in its own schema and role at positions
that do not overlap. It compares every column, both checkpoints, the ledger
and quarantine through:

- a revision of every policy the compiled list cites, an uncited key and a key
  that is not a string, documents bound as numbers, arrays and objects
- confirmations of the current and an older revision and of an unknown page
- handback in both directions
- PostgreSQL's rejections on each member and blocked streams
- recovery: a lost marker, an operator rebuild, member retries and a reset
  with blocked streams

The group is required during bootstrap and Commercial Terms is an optional
source mounted only when present. The native host can serve the group only
where both sources are mounted. Its cutover needs the runbook's readiness
fingerprint, bootstrap ordering and handback rehearsal like any other group.
