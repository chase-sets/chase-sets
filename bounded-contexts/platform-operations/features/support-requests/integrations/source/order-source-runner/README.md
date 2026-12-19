# Support order source projection runner

The opt-in `native-postgres` feature runs one leased pass of
`support-order-source-projection` (source Ordering, target Platform
Operations, subscription `support.order-source-projection` version 1,
revision 1, checkpoint `support-order-source-projection:ordering:v1`), its
leased replay-only recovery and the operator's blocked-stream retry. Its
settings are checked against Platform Operations' worker-graph contract and
`context.json`, and its handlers against the incumbent's text. This crate has
no worker selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Ordering fact becomes the one statement of the incumbent
`buildSupportOrderSourceProjectionHandlers`:

- `ordering.order.created` upserts the order with its buyer, trimmed buyer
  email, seller, total and return context, stamped with the server's `now()`.
  A re-creation keeps the status and creation time.
- `ordering.order.cancelled` and `ordering.order.ready-for-fulfillment-recorded`
  set the status and its time.

The return context is built as the incumbent builds it, then sent as its
`JSON.stringify` text for the `jsonb` placeholder:

- `data.lines ?? []` is mapped; anything else that is not an array throws.
- A null line throws; a primitive or array line reads no member.
- `lineId`, `listingId`, `itemTitle` and the graded card's company and
  grade go through JavaScript's `String`: an array joins its elements and an
  object is `[object Object]`.
- The quantity is `Math.max(1, Math.trunc(Number(quantity ?? 1)))`, with
  ECMAScript's string-to-number rules (trimming, radix literals, `Infinity`);
  NaN and Infinity become JSON null.
- `gradedCard` follows JavaScript truthiness; `productSummary` and the
  certification number pass through.

The destination's email is trimmed as `String.prototype.trim` does, and an
empty result is NULL. A present email that is not a string throws, as calling
its missing `trim` does. Every throw happens before the statement, quarantines
the stream on both sides and writes nothing, as do PostgreSQL's rejections (a
missing id, a total `numeric(12,2)` cannot hold). The plan is `plan` in
`src/lib.rs`; the statement runs in `src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. A replay
re-applies every fact over the kept rows and converges on the same rows,
except the `now()` times, which neither side reproduces.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. Ordering writes none.
- A `0x`, `0o` or `0b` quantity literal wider than 64 bits stalls the group
  rather than round it. Ordering writes numeric quantities.

## Evidence and cutover

`support-order-source-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Ordering facts. It compares the table (totals, return
contexts and times as the server renders them; the `now()` times by which
time they came from and their order), the checkpoint, the ledger and
quarantine through:

- text and number totals and one PostgreSQL rounds, trimmed and blank
  emails, graded lines and members JavaScript coerces
- a re-creation that keeps its status, a cancellation before creation,
  readiness and cancellation
- a creation on a foreign stream and the type filter
- handback in both directions, replay in place and operator rebuild
- throws (text lines, a non-string email, a null line after a valid one) and
  rejections (a missing buyer, a non-numeric and an oversized total) with
  their retries
- a replay that stops on blocked streams

The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.
