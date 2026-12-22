# Marketplace review projection runner

The opt-in `native-postgres` feature runs one leased pass of
`marketplace-review-projection` (source and target Marketplace, subscription
`marketplace.marketplace-review-projection` version 1, revision 2, checkpoint
`marketplace-review-projection:marketplace:v1`), its leased truncating recovery
and the operator's blocked-stream retry. The host serves it as the `review`
group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. The tests pin `projection.ts` and `scoring-projection.ts`
whole, each statement's text, and the subscription and group against
Marketplace's worker-graph contract and `context.json`.

## What it writes

1. `submitted` upserts the review page. The same statement reads the order's
   hold page for the held flag and first contribution. A submission without a
   window is revealed at once.
2. `updated`, `withdrawn` and `revealed` change the review and then refresh its
   subject's summary; only a hidden review takes a reveal.
3. `feedback-redacted`, `reply-submitted` and `reply-withdrawn` change the
   review row alone.
4. `review-scoring.disposition-projected.v1` upserts the order's scoring page.
   Only if that stored, it scores the order's reviews and refreshes each
   distinct subject they name.

Values bind as node-postgres binds them. The scoring normalizers come from
`infrastructure/event-core-postgres/native-review-scoring`, and the summary
refresh and value rendering from `review-hold-runner`, which runs the same
statement. The review pages' trigger marks the order's opportunity work in the
same transaction.

The incumbent's quirks are kept: an edit, withdrawal or reply is not guarded by
version, and an update that returns an empty subject refreshes nothing.

## Differences from the incumbent

- An object bound as text stalls the group until a handback. node-postgres
  sends its `JSON.stringify` text in the member order its jsonb payload parsed
  to, which this port does not reproduce.
- A payload that is not an object stalls both sides: the incumbent's page read
  refuses it too.
- A number beyond the double range (`1e400`) does not parse here and stalls the
  group.
- A quarantined fact records this runner's fixed rejection, not PostgreSQL's or
  the normalizer's message.

Marketplace writes none of these shapes. The census before wiring should look
for them.

## Evidence and cutover

`review-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on separate schemas of one disposable database over the same stored
facts and hold pages. It compares every column of the three pages, the marked
opportunity work, the ledger and the quarantine through every statement,
handback in both directions, truncate and replay, an operator rebuild,
rejections and normalizer throws with their retries, a stalled value and a
rebuild with blocked streams.

`marketplace-review-hold-projection` writes the held flags on these review
pages and the same summaries, and a submission reads its hold page, so
coordinate the two groups' handbacks and rebuilds.

The native target role needs `SELECT`, `INSERT`, `UPDATE` and `TRUNCATE` on the
three pages, `SELECT` on `marketplace_review_hold_pages`, and `SELECT`, `INSERT`
and `UPDATE` on `marketplace_review_opportunity_work`.
