# Google Shopping feed-row projection backend

Unwired. Plans the twelve Catalog facts of
`discovery.catalog-google-shopping-feed-row-projection` (checkpoint
`discovery-google-shopping-feed-row-projection:catalog:v2`) and applies them on a
caller-owned transaction: for each listing of the catalog item, build the feed
row, upsert it and debounce an incremental sync request. The TypeScript
projector, worker registrations and schema are unchanged. This crate opens no
session, owns no lease, advances no checkpoint and selects no worker.

`apply::refresh_listing` is the single-listing refresh the Discovery market
projection also calls, so a later native market writer can share it.

## Evidence boundary

[`feed-row-projection-planner.test.ts`](../feed-row-projection-planner.test.ts)
drives the real handlers with a recording query port over synthetic facts rows
and pins every bind in `feed-row-binds.ndjson`, and the incumbent's statement
texts in `incumbent-statements.json`. The Rust tests replay each record through
`plan` and `apply` against a fake transaction and require identical binds,
including the serialized payload and its SHA-256, and identical statement text.
The incumbent's throwing cases must fail here too. Regenerate both files with
that test's snapshot update only after inspecting the incumbent change.

This is not database, replay, handback or cutover evidence. That needs a runner
and a disposable PostgreSQL parity run, as for the category and search groups.

## Differences from the incumbent

- **Paging.** The incumbent refreshes every listing of the item in one handler
  call, in database collation order. This refreshes at most 500 per transaction
  in `COLLATE "C"` order after a saved cursor, reads one more to know whether it
  is done, and leaves a chunk larger than the remaining allowance whole. Each
  listing's row is independent, so order does not change the result. A listing
  inserted behind the cursor mid-event is refreshed by its own market fact.
- **Decode refusals.** Created and display-identity facts need a JSON object
  payload with a string `itemId` or `catalogItemId`; the incumbent would bind a
  number as text or no-op on null. Other facts need a string stream ID with the
  exact `catalog.item-` prefix (the incumbent throws) and never read the payload.
  The event and its timing must be objects with string type and `recordedAt`.
- **Asset ordering.** Catalog-detail variants sort by width, then density,
  both descending, and `sort` reads a NaN difference as equal. Finite keys, and
  also all-missing widths or equal infinite widths, give a consistent order whose
  stable result V8 also produces. Mixing NaN and numeric widths among three or
  more variants, or NaN and numeric densities among equal widths, does not: the
  incumbent's result then depends on V8's sort, so this refuses rather than
  guess. Above 32 variants with any non-finite key it refuses without checking.
- **JSON decoding.** A JSONB string member is parsed again, as `arrayValue`
  and `objectValue` do. `serde_json` rejects lone surrogate escapes, nesting past
  128 levels and numbers beyond the double range, all of which `JSON.parse`
  accepts. The same limits apply when a runner decodes the JSONB columns
  themselves. All are refusals.
- **URLs.** Image URLs are parsed with the `url` crate, a WHATWG implementation,
  and its host string stands in for `URL.hostname`. Unlike Node, it validates
  ASCII `xn--` labels (`https://xn--a.com/x` parses in Node). A reached
  candidate that fails IDNA is a refusal, not `invalid-image-url`, including
  the many IDNA failures Node also rejects, so the refusal is broader than the
  disagreement. Other parse failures and every other host form checked in review
  matched Node. Unicode table drift could still let this accept a host Node
  rejects.

Before cutover, census stored listing and item rows for these shapes, as the
category and search groups did for their events.

`Transaction::allowance` must be the full budget at the start of a fresh
transaction, as the search runner requires; a smaller allowance leaves every
chunk pending.

These unit tests do not yet run in CI. The Vitest test runs there and pins the
incumbent side only.

## JavaScript semantics kept

`js.rs` reproduces what the mapping relies on: the `trim` and `\s` whitespace
set (U+FEFF yes, U+0085 no), `Number()` including radix prefixes and
`Infinity`, relational coercion of JSON widths, `toFixed(2)` on the exact
binary value with ties rounded up and exponent text from 1e21,
`encodeURIComponent`, full-Unicode case mapping (`uß` uppercases to `USS`), the
ASCII `\bnew\b` boundary, and `stableJsonStringify` key order for the payload
hash.