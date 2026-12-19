# Collections Saved List picker projection runner

The opt-in `native-postgres` feature runs one leased pass of
`collections-saved-list-picker-projection` (source and target Collections,
subscription `collections.saved-list-picker-projection` version 1, revision 1,
checkpoint `collections-saved-list-picker-projection:collections:v1`), its
leased replay-only recovery and the operator's blocked-stream retry. Its
settings are checked against Collections' worker-graph contract and
`context.json` (whose manifest subscription the worker builds), and its
statements against the incumbent's templates and values arrays in
`picker-projection.ts`. This crate has no worker selection, grant, readiness,
wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Saved List fact becomes the one statement of the
incumbent `buildSavedListPickerProjectionHandlers`, sent as its template text:

- `created` upserts the list from the stream's list id with its owner, title
  and creation time, active with no lines. A conflict resets every column, so
  a creation replayed after lines clears their counts.
- `details-changed` sets the title, `archived` the lifecycle.
- `line-added` adds one line and its quantity and records the line's quantity;
  `line-changed` replaces the line's recorded quantity in the total;
  `line-removed` removes one line and its recorded quantity. Counts floor at
  zero.
- `visibility-changed`, `cover-changed` and `line-reordered` set only the
  version and time, falling back to the fact's recorded time when the payload
  has no `changedAt`.

Every statement sets the list version to the fact's stream version, and every
statement but the creation updates only an existing row. Every bind is what node-postgres sends: SQL NULL
for null or undefined, a string as itself, and a number or boolean as its
`JSON.stringify` text. A stream id outside `collections.saved-list-` throws in
the incumbent (`extractIdFromStreamId`) before any member is read and
quarantines the stream, as do PostgreSQL's rejections (a missing title or
time, a fractional or text quantity, a total below zero, a time PostgreSQL
cannot parse). The plan is `plan` in `src/lib.rs`; the write runs in
`src/postgres.rs`.

The group's reset is replay-only, as `context.json` declares. The line
statements are relative, but every list's replay starts at its creation, which
resets the row, so a replay converges on the same rows. Collections also
registers the incumbent handlers as a projection handler set; that set names
the same declared subscription rather than an inline or second write path, and
no other code writes the table.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one.

## Evidence and cutover

`collections-saved-list-picker-native-runner-parity.db.test.ts` runs the
example binary against the incumbent on separate schemas of one disposable
database over the same stored Collections facts. It compares every column of
the table (line quantities as jsonb text, times as the server renders them),
the checkpoint, the ledger and quarantine through added, changed and removed
lines, renames, touches with and without their own time, archiving, a number
title and line id, a text quantity, a recreation after lines, a removal that
floors at zero, updates to a missing list, the type filter, handback in both
directions, replay in place, operator rebuild, throws (foreign streams) and
rejections with their retries, and a replay that stops on blocked streams.
The group is required during bootstrap, so its cutover needs the runbook's
readiness fingerprint, bootstrap ordering and handback rehearsal like any
other group.