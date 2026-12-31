# Google Shopping feed-row projection runner

Registered with the native host as `feed-row`, off unless the worker lists it
in `WORKER_NATIVE_PROJECTION_GROUPS` (the host is then given the worker's
indexing decision and attests it). The opt-in `native-postgres` feature runs one leased pass of
`discovery.catalog-google-shopping-feed-row-projection` (Catalog to Discovery,
revision 1, checkpoint `discovery-google-shopping-feed-row-projection:catalog:v2`)
with the [backend](../feed-row-projection-backend/README.md). The caller
supplies the worker's `CHASE_SETS_MARKETPLACE_INDEXING` decision.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. The backend is synchronous and chooses each statement from the
previous result, so only its planner runs off-thread and asks for one
statement at a time over a channel. Dropping the pass closes the channel; no
background task keeps a session or permission to write. Recovery
(`recover_fenced`) resets the group's rows and checkpoint and replays under
the group lease. `retry_fenced` is the operator retry of one blocked stream.

## Differences from the incumbent

- **Cards without listings.** The incumbent reads a card's listings and saves and
  clears a cascade cursor for every fact. This runner first asks in one read whether the
  card has a listing or an earlier transaction began this fact's cascade. If neither, the
  fact is done. The rows, requests, ledger and cursors are the incumbent's.
- **Bounded cascade.** The incumbent now declares the same 500-listing
  cascade chunk (`projectionCascadeChunkSize`) with an explicit
  `checkpointBatchSize` of 100, and refreshes an item's listings through
  `runBoundedProjectionCascade`. Declaring both gives every event a cascade
  controller, in a multi-event batch too: the incumbent tries the batch and,
  if a cascade does not fit, retries it in per-event transactions. Both
  writers keep the 100-event stride and refresh at most one 500-listing budget
  of an item per event and pass, in listing id order, under one cursor site.
  The native runner shares one budget across a pass; the incumbent gives each
  event its own. A partial chunk commits the started claim and the saved
  cursor without advancing past the event; the next pass, of either writer,
  continues after the cursor. The incumbent compares ids as JavaScript
  strings and this runner as `COLLATE "C"`; they agree for the ASCII listing
  ids Marketplace issues. Without a cascade controller (a TypeScript rebuild)
  the incumbent refreshes every listing of the item at once. Declaring the
  batch size also enables the runtime's transaction-budget poison escalation
  for this subscription, as for the other bounded-cascade subscriptions.
- **Handback.** If the lease moves to the other writer part-way through a
  cascade, in either direction, it resumes from the saved cursor with the
  claim still started, refreshes the rest and completes the claim, which
  clears the cursor. The incumbent does this whether the handed event is
  alone in its pass or batched with later facts.
- **Limits.** 5-second statements, 8-second idle transactions and a 40-second
  pass, as the other native Discovery runners use, not the incumbent's.
- **Decoding.** The runner decodes the facts columns as node-postgres returns
  them: text, parsed JSONB and int4. A JSONB number beyond the double range or
  nesting past 128 levels is a refusal, not a value. The backend's own decode,
  ordering and URL differences are in its README.
- **Refusals stall or quarantine.** Where the incumbent may apply what this
  port refuses (those top-level JSONB limits, a created or display fact whose
  item id is not text, an inconsistent asset order, an IDNA host), the pass
  fails transiently and the group stalls on that event until it is handed
  back, instead of blocking a stream the incumbent would keep. A foreign
  stream ID, a malformed fact row, a shape the incumbent's builder throws on,
  or a double-encoded JSONB string that does not parse quarantines the stream,
  as the incumbent does. A double-encoded string that `JSON.parse` accepts but
  `serde_json` does not (a lone surrogate, deep nesting, an out-of-range
  number) falls in that last group, so it quarantines where the incumbent
  applies.

## Evidence boundary

Unit tests check the manifest binding, plan identities and statement codecs.
They do not establish database parity. The opt-in
[`feed-row-native-runner-parity.db.test.ts`](../feed-row-native-runner-parity.db.test.ts)
compares feed rows, sync requests, claims, quarantine and recovery with the
real TypeScript subscription over every subscribed fact, a 501-listing cascade
in two native passes, handbacks part-way through a cascade in both
directions (including one where the handed event shares the incumbent's batch
with a later fact), lost-marker recovery, indexing off, and a builder throw that
quarantines one stream while another keeps moving. A skipped test is not a
handback receipt.

Use only a fresh disposable PG18 cluster. Set `DISCOVERY_FEED_ROW_RUNNER_URL`
to a literal 127.0.0.1 nondefault port, with database and disposable superuser
owner both `feed_row_runner_parity` and an independent 64-hex password. Set the
database comment externally to `feed-row-runner-parity:` followed by the fresh
64-hex `DISCOVERY_FEED_ROW_RUNNER_MARKER`. Set `DISCOVERY_FEED_ROW_RUNNER_BINARY`
to the absolute path of the `feed_row_projection_runner_parity` example built
with `native-postgres`. The admin creates separate limited source, target and
lease roles for the TLS probe. Destroy the cluster afterward. This does not
prove managed authority or live cutover.

## Before cutover

- Census stored Catalog item facts, listing rows and item rows against the
  backend's decode and binding differences. A stricter refusal can quarantine
  a stream the incumbent would have accepted.
  [Native Group Census](../../../../../../.github/workflows/native-group-census.yml)
  with group `feed-row` and the environment's `indexing` input rebuilds the
  group from stored facts into an empty disposable target, and reports a stall
  and what is quarantined. Alone it checks only the Catalog facts, because
  there are no listings to build rows for. `item-detail,market,feed-row` fills
  those first. It never reads the rows already stored in Discovery.
- Host the runner, then enable it in staging and production through the same
  census, canary and handback steps as the category and search groups.