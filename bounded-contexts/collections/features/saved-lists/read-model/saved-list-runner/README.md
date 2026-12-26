# Collections Saved List summary projection runner

The opt-in `native-postgres` feature runs one leased pass of
`collections-saved-list-projection` (source and target Collections,
subscription `collections.saved-list-projection` version 1, revision 1,
checkpoint `collections-saved-list-projection:collections:v1`), its leased
truncating reset and replay and the operator's blocked-stream retry. Its
settings are checked against Collections' worker-graph contract and
`context.json` (whose manifest subscription the worker builds from the
projection's own handler set), and its statements against the incumbent's
templates and values arrays in `projection.ts`. This crate has no worker
selection, grant, readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Saved List fact becomes the statements of the incumbent
`buildSavedListProjectionHandlers`, in its order, sent as its template text:

- `created` upserts the summary from the payload's list id, owner, title,
  description, visibility and creation time, active with no lines. A conflict
  resets every column, so a creation replayed after lines zeroes their counts
  and keeps the lines.
- `details-changed`, `archived`, `visibility-changed` and `cover-changed`
  update the summary's columns.
- `line-added` inserts the line after the list's last position, or updates in
  place a line the list already holds; `line-changed` updates its quantity,
  notes and tags; `line-removed` deletes it and closes its gap;
  `line-reordered` renumbers the list with the line after `afterLineId`, or
  first when that is null or missing. Each then runs `refreshMembership`,
  which recounts the list's lines and units and clears the cover when it names
  the removed line.

Every summary write is guarded by the fact's stream version and records its
global position; every line write but the reorder and the gap shift is
guarded by the line's version. Every bind is what node-postgres sends: SQL
NULL for null or undefined, a string as itself, a number or boolean as its
`JSON.stringify` text, and the selected options and private tags as their
`JSON.stringify` text cast to jsonb, which keeps neither member order nor
number spelling. `line-added` reads `data.product.catalogItemId` before any
write, so a null or missing product throws and quarantines the stream; any
other product that is not an object binds its members as NULL. PostgreSQL's
rejections quarantine the stream the same way (a missing title, time,
visibility, product or option list, a quantity that is zero, fractional or
text, a product the list already holds, a line id another list holds, a time
PostgreSQL cannot parse). The plan is `plan` in `src/lib.rs`; the writes run
in `src/postgres.rs`.

A line is known by its list and its line id. The table's primary key is still
the line id alone, until a later migration, so for now a line id is in one
list only: a list that adds a line id another list holds has its stream
quarantined, and the other list's line stays as it is.

The group's reset truncates both owned tables, as `context.json` declares,
and a foreign key from outside the group refuses it without touching the rows
or generation. Collections also registers the incumbent handlers as a
projection handler set; the manifest subscription names that set rather than
an inline or second write path, and no other production path writes either
table (only test fixtures and seed helpers write rows directly).

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one.
- The lines' `(list_id, position)` uniqueness is deferred to commit. The
  handlers' own writes keep positions unique (an append takes the next
  position, a removal shifts only the positions above it, a reorder
  renumbers the whole list), so neither side has a commit-time violation to
  handle. If another writer ever broke that, the incumbent's page commit
  would fail its pass and the native runner would report an unconfirmed
  drain: both stall rather than quarantine.

## Evidence and cutover

`collections-saved-list-native-runner-parity.db.test.ts` runs the example
binary against the incumbent on separate schemas of one disposable database
over the same stored Collections facts. It compares every column of both
tables (jsonb as text, times as the server renders them), the checkpoint, the
ledger and quarantine through added, repeated, changed and removed lines,
covers, every reorder shape including an unknown line, renames, archiving, a
number title and line id, a text quantity, a recreation after lines, lines
and covers on a missing list, a creation on another context's stream, the
type filter, handback in both directions, truncate and replay, operator
rebuild, a foreign-key refusal, throws and rejections with their retries,
among them a line id another list holds, array and object binds that stall
the native side and apply on handback, and a replay that stops on blocked
streams. The group is not required during bootstrap; its cutover still needs
the runbook's readiness fingerprint and handback rehearsal like any other
group.
