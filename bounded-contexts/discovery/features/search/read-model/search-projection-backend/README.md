# Discovery search projection backend

Unwired. Decode the Catalog transport envelope into a `Plan` with a mirror identity, recorded time, typed write and refresh scope. Apply it on a caller-owned transaction. This crate does not open sessions, own leases, advance checkpoints, reset tables or select a worker.

Created facts use their payload IDs. Display identity and aliases use `catalogItemId`; contents use the outer container pair for replacement and each eligible line's own identities for insertion. Other facts strip the exact stream prefix, including when the payload contains a competing ID. A category position is a signed bigint, not a JavaScript number.

## Decode and binding differences

These are refusals, not repairs of history. The TypeScript handler may throw, serialize a malformed JSON value, or pass a value to the driver for implicit conversion. Do not assume the driver rejects it.

- The transport needs a string type and recorded time, object data, and a string stream ID where used. An unknown handler, wrong prefix or absent, malformed or overflowing category position is refused. No extra nonempty-ID or timestamp policy is imposed.
- Required IDs must be strings: created item, blueprint, field, reference record, dimension and category IDs; resolved item IDs; assigned blueprint; set/cleared field; assigned/removed category; rule dimension; option and reorder IDs. In particular, an absent or null removal selector is never a request to clear every entry. A missing field **value** is different: JSON omits that member, whereas explicit null survives.
- Required text (display title, alias language, reference type and key) and non-null optional text (item language, display subtitle, field key and value type, dimension value kind, option code and status) must be strings. Creation uses subtitle truthiness; the display fact instead trims a string and rejects non-string, non-null subtitles.
- Localized maps are retained without validating every translation. A null values container, a non-string selected translation, a selected inherited Object property, a string conversion that would throw, or a lone surrogate cannot supply text. Empty and nullish fallback follow the handler, not the category planner. Plain values stringify with JavaScript number and array semantics.
- Tags and image URLs require string arrays; setting an image fallback requires an object (clearing is separate). Assets, badges, aliases, relationships and rule conditions use the handler's non-array-to-empty coercion. Arbitrary JSON field values, attributes and array members stay opaque.
- Rules and reorder lists must be arrays with string identities, not null entries or non-array inputs to `.map`. Original indexes must fit int32. Option display order must be an integral int32 and numeric value a JSON number after nullish defaults. No parsing numeric strings.
- Contents require an array, never an accidental string iterable, and no null lines. The outer container item ID and retained line, container item, contained item and content type IDs must be strings. Outer and retained line product IDs must be present as strings or explicit null. Skip unresolved or falsy-contained-item lines before binding. A non-number weight defaults to 0.2; numbers clamp to [0, 1].

### Additional document refusals

- Mirror snapshots require the projected scalar types, including string field IDs, an array of field entries (a missing value is allowed), int32 dimension orders and null, number or parseable numeric text for an option's numeric value. The incumbent can treat a non-array field container as empty, coerce a bad number or silently skip malformed entries.
- An expanded relationship needs string `referenceId` and `relationshipType`. A dangling string ID still contributes its edge label. A localized field needs an object or array of values and string truthy translations; the incumbent may stringify non-string entries or throw. The planner's string-conversion refusals also apply here.
- Weighted aliases with non-null, non-string hashes or unknown base weights are refused rather than relying on JS object identity or an undefined bucket. Missing and null hashes are separate keys. Text-only entries still contribute to embedding; disabled aliases bypass weighting and term collection, not embedding.

## Document boundary

Give `Mirrors::document` the item, the matching blueprint, active category rows, filterable definitions, the reference graph (roots plus four hops), the ordered active dimension-option join for that blueprint, container text rows in return order and the current alias switch. Preserve JSONB driver member order, not the event's original insertion order. Category deduplication can produce a separate guarded repair. Missing or archived items produce no upsert. Draft items have no identity terms.

The document borrows scalar display/media identity and timestamp from the source and supplies serialized JSON binds, natural keys, facet sort metadata, eight English/simple A-D text inputs, the SHA-256 of the normalized embedding text, and active-item identity terms. Reference text visits each acyclic path; facets visit each ID once per root. The embedding uses English collation, NFKC and a shared 4,000-code-point description budget. Check ICU data against the target Node runtime before cutover.

`content_text` supplies both product-content string binds for inserts and refreshes. The planner clamps each stored line weight; the container folds distinct nonblank strings into D regardless of that weight. There is no SQL ORDER BY on the contents read. Do not sort it or re-tokenize its already prepared simple text.

## Transaction boundary

`apply::apply` issues fixed live-table queries on one transaction, including the pre-write slug lookup, guarded category mutation and post-mutation document reads. Reference expansion follows four edges in both directions. PostgreSQL weights the English and simple vectors, preserves embeddings only for equal hashes and owns the millisecond source guard. Only a successful document upsert replaces terms. Market columns are never overwritten. As in the incumbent, a missing contained item uses the caller's clock for its content refresh; present items use the source row timestamp.

A structural fan-out visits one bounded site. Load and save its cursor via the caller's transaction under the checkpoint key, event ID and site ordinal in `event_projection_cascade_progress`. Each pass re-reads affected IDs, deduplicates and orders them as UTF-16, and refreshes at most 500 strictly after the saved ID. On `Partial`, commit the chunk and cursor together but leave the claim started and checkpoint pinned. On completion, the caller clears progress and completes the claim in the same transaction. Direct containing-product refreshes are one hop in return order, not a second bounded site.

- Refuse malformed required read rows (including affected IDs and returned container IDs) and document decoding errors. Any port error, including cursor persistence, must roll back the transaction. No retry, quarantine or ambiguous-commit decision belongs to this layer.
- The disposable example additionally refuses malformed or oversized input frames (8 MiB including newline), invalid plans, missing bind slots, missing cursor slots and mismatched statement counts. Its input, plan decode and dictionary errors are distinct. These protocol checks are not event policy.

## Differential checks

The adjacent Vitest test invokes the real TypeScript handlers with a recording query port and checks the full handler roster. Its `handler-binds.ndjson` snapshot contains synthetic inputs and ordered mirror/redirect arguments. Rust unit tests consume that same file, project the typed plans into bind order and compare them. Refresh scopes and stale redirect decisions have separate controls. Regenerate with the focused Vitest test's snapshot update only after inspecting incumbent changes.

The planner fixture returns an old slug, successful writes and no dependent rows. The companion `search-projection-document.test.ts` drives the real product-contents handler through a recording query port, supplies synthetic mirror rows and records `document-binds.ndjson`. Rust builds the content rows and compares all 35 item binds (including JSON bytes), category repair and term arguments. These are not database, cascade or replay proofs.

The opt-in `search-projection-transaction.db.test.ts` requires all of `DISCOVERY_SEARCH_TX_PARITY_URL`, `DISCOVERY_SEARCH_TX_PARITY_MARKER` and `DISCOVERY_SEARCH_TX_PARITY_BINARY` (absolute `search_projection_replay` example). Use only a fresh disposable PG18 database and non-superuser owner both named `search_projection_parity`, on literal IPv4 loopback and a non-default port. Preinstall vector and pg_trgm and set the database comment externally to `search-projection-parity:` plus the fresh 64-hex marker. The URL uses `postgresql` and an independent 64-hex password.

The TypeScript subscription records statement dictionaries. The example has no database credentials and emits fixed SQL and indices, never row values. The fixture checks SQL and bind order before executing each query in the other schema, returning only that schema's results to Rust. Both sides use the real subscription controller, ledger and checkpoints. This covers replay and incumbent handback, not generation reset, connector authority, production grants or cutover.
