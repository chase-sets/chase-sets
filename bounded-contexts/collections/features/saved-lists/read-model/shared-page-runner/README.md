# Collections Saved List shared page projection runner

The opt-in `native-postgres` feature runs one leased pass of
`collections.saved-list-shared-page-projection` (source and target
Collections, subscription
`collections.collections.saved-list-shared-page-projection` version 1,
revision 1, checkpoint
`collections.saved-list-shared-page-projection:collections:v1`, streams
under `collections.`), its leased truncating reset-and-replay recovery and
the operator's blocked-stream retry. Its settings are checked against
Collections' worker-graph contract, `context.json` and the projection handler
set registered in `support/runtime-support/services.ts` (the group has no
manifest subscription; the worker builds a local one from the handler set),
and its statements against the incumbent's templates and values arrays in
`shared-page-projection.ts`. This crate has no worker selection, grant,
readiness, wake, session or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each Saved List or sharing fact becomes the statements of the
incumbent `buildSavedListSharedPageProjectionHandlers`, in its order and
sent as its template text:

- `created` upserts the page (private, active; a conflict keeps its lines,
  order, cover and disclosure) and the owner's access policy.
- `details-changed`, `archived`, `visibility-changed` and
  `cover-changed` update the page.
- `line-added` upserts the line with its product as JSON text, then appends
  a new line id to the page's order and counts it; `line-changed` sets the
  line's quantity, then touches the page.
- `line-removed` deletes the line, then removes it from the order and count
  only when the delete returned a row, and clears a cover that named it.
- `line-reordered` reads the page's stored order (its strings only), applies
  `reorderLine` and writes the result. A null `afterLineId` moves the line
  to the front; a missing or unknown one, or an unknown or non-string line,
  leaves the order as it was.
- `configured` upserts the access policy, then the page's disclosure and
  policy version; `disclosure-changed` sets the disclosure, then the
  policy's version; `unlisted-access-rotated` and `-revoked` update the
  policy, then the page's policy version.

Every page write sets the stream's version from the fact (`streamVersion`:
the version when it is a safe non-negative integer, otherwise 0). Every bind
is what node-postgres sends: SQL NULL for null or undefined, a string as
itself, and a number or boolean as its `JSON.stringify` text; the product
and the new order bind their `JSON.stringify` text, whose member order and
number spelling the jsonb cast does not keep. Reading a member of a null or
missing `disclosure` throws in the incumbent, after the configured policy
write and before any write on a disclosure change; the fact's writes roll
back and its stream is quarantined on both sides, as it is on PostgreSQL's
rejections (a missing title, product or time, a quantity below one, a
product that is not an object, an unknown visibility, a line or policy for a
missing page). The plan is `plan` in `src/lib.rs`; the writes run in
`src/postgres.rs`.

The group's reset truncates its three owned tables in one statement, as
`context.json` declares and the incumbent's default reset does: the lines
and policies reference the pages, and no table outside the group references
them. A table outside the group that holds a foreign key to one of them makes
this port refuse the reset rather than cascade it.

## Differences from the incumbent

- A payload that is not an object stalls the group without writing, as the
  incumbent's page read refuses it itself.
- A member bound as an array or object stalls the group rather than send a
  different text: node-postgres sends a PostgreSQL array literal, or the
  object's `JSON.stringify` text in its jsonb key order. No producer writes
  one. The same holds when the incumbent would have thrown or been rejected
  for another reason in the same fact: the port stalls first.
- The reset keeps the session's statement timeout, so a long lock wait
  refuses rather than blocks.

## Evidence and cutover

`collections-saved-list-shared-page-native-runner-parity.db.test.ts` runs
the example binary against the incumbent on separate schemas of one
disposable database over the same stored Collections facts. It compares
every column of the three tables (jsonb as text, times as the server renders
them), the checkpoint, the ledger and quarantine through lines added twice,
changed and removed (held and not held), cover changes and clearing, each
kind of reorder, renames, visibility, archiving, sharing configuration,
disclosure changes, rotation and revocation, a number title and line id, a
text quantity, a recreation that keeps its lines, facts on a missing list,
the type and stream filters, handback in both directions, a truncating
replay over stray rows, operator rebuild, a foreign-key dependent that
refuses the truncate, throws and rejections with their retries, array and
object binds that stall and are applied on handback, and a replay that stops
on blocked streams. The group is not required during bootstrap; its cutover
still needs the runbook's readiness fingerprint and handback rehearsal like
any other group.
