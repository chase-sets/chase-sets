# Discovery search projection planner

Unwired. Decode the Catalog transport envelope into a `Plan` with a mirror identity, recorded time, typed write and refresh scope. The caller must supply the previous slug and category write outcome to resolve redirects. Build search documents separately from post-mutation mirror snapshots. This crate does not execute SQL, walk cascades, reset tables, run subscriptions or own checkpoints.

Created facts use their payload IDs. Display identity and aliases use `catalogItemId`; contents use the outer container pair for replacement and each eligible line's own identities for insertion. Other facts strip the exact stream prefix, including when the payload contains a competing ID. A category position is a signed bigint, not a JavaScript number.

## Decode and binding differences

These are refusals, not repairs of history. The TypeScript handler may throw, serialize a malformed JSON value, or pass a value to the driver for implicit conversion. Do not assume the driver rejects it.

- The event and its timing must be JSON objects, not positional arrays. The transport needs a string type and recorded time and object data. Only handlers that read the stream ID or global position require the corresponding string. An unknown handler, wrong prefix or absent, malformed or overflowing category position is refused. No extra nonempty-ID or timestamp policy is imposed.
- Required IDs must be strings: created item, blueprint, field, reference record, dimension and category IDs; resolved item IDs; assigned blueprint; set/cleared field; assigned/removed category; rule dimension; option and reorder IDs. In particular, an absent or null removal selector is never a request to clear every entry. A missing field **value** is different: JSON omits that member, whereas explicit null survives.
- Required text (display title, alias language, reference type and key) and non-null optional text (item language, display subtitle, field key and value type, dimension value kind, option code and status) must be strings. Creation uses subtitle truthiness; the display fact instead trims a string and rejects non-string, non-null subtitles.
- Localized maps are retained without validating every translation. A null values container, a non-string selected translation, a string conversion that would throw, or a lone surrogate cannot supply text. A default locale selecting an inherited property is refused before first-value fallback, including Object prototype members and String, Array or Number methods on malformed containers. English and explicit own translations still take precedence. Empty and nullish fallback follow the handler, not the category planner. Plain values stringify with JavaScript number and array semantics.
- Tags and image URLs require string arrays; setting an image fallback requires an object (clearing is separate). Assets, badges, aliases, relationships and rule conditions use the handler's non-array-to-empty coercion. Arbitrary JSON field values, attributes and array members stay opaque.
- Rules and reorder lists must be arrays with string identities, not null entries or non-array inputs to `.map`. Original indexes must fit int32. Option display order must be an integral int32 and numeric value a JSON number after nullish defaults. No parsing numeric strings.
- Contents require an array, never an accidental string iterable, and no null lines. The outer container item ID and retained line, container item, contained item and content type IDs must be strings. Outer and retained line product IDs must be present as strings or explicit null. Skip unresolved or falsy-contained-item lines before binding. A non-number weight defaults to 0.2; numbers clamp to [0, 1].

### Additional document refusals

- Mirror snapshots and their rows must be named objects, not positional arrays. They require the projected scalar types, including string field IDs, an array of field entries (a missing value is allowed), int32 dimension orders and null, number or parseable numeric text for an option's numeric value. The incumbent can treat a non-array field container as empty, coerce a bad number or silently skip malformed entries.
- Document, contained-item and field text enumerate translations, but refuse a declared default that would select an inherited member under the planner's rules. The incumbent can index other translations instead. English and own-key precedence are unchanged. Reference attributes and alias language buckets are enumerated as data, not resolved as default locales.
- An expanded relationship needs string `referenceId` and `relationshipType`. A dangling string ID still contributes its edge label. A localized field needs an object or array of values and string truthy translations; the incumbent may stringify non-string entries or throw. The planner's string-conversion refusals also apply here.
- Weighted aliases with non-null, non-string hashes or unknown base weights are refused rather than relying on JS object identity or an undefined bucket. Missing and null hashes are separate keys. Text-only entries still contribute to embedding; disabled aliases bypass weighting and term collection, not embedding.

## Document boundary

Give `Mirrors::document` the item, the matching blueprint, active category rows, filterable definitions, the reference graph (roots plus four hops), the ordered active dimension-option join for that blueprint, container text rows in return order and the current alias switch. Preserve JSONB driver member order, not the event's original insertion order. Category deduplication can produce a separate guarded repair. Missing or archived items produce no upsert. Draft items have no identity terms.

The document borrows scalar display/media identity and timestamp from the source and supplies serialized JSON binds, natural keys, facet sort metadata, eight English/simple A-D text inputs, the SHA-256 of the normalized embedding text, and active-item identity terms. Reference text visits each acyclic path; facets visit each ID once per root. The embedding uses English collation, NFKC and a shared 4,000-code-point description budget. Check ICU data against the target Node runtime before cutover.

`content_text` supplies both product-content string binds for inserts and refreshes. The planner clamps each stored line weight; the container folds distinct nonblank strings into D regardless of that weight. There is no SQL ORDER BY on the contents read. Do not sort it or re-tokenize its already prepared simple text.

Cut C owns the actual reads (including option ordinality, active filtering and join order), mirror mutations, guarded deletion/repair/upsert, PostgreSQL `to_tsvector` and `setweight`, embedding retention on equal hashes, and identity-term replacement only after an applied upsert. SQL facet aggregation and tie-breaking are not projection-side sorts. Market signals and embedding generation are not document inputs.

## Differential checks

The adjacent Vitest test invokes the real TypeScript handlers with a recording query port and checks the full handler roster. Its `handler-binds.ndjson` snapshot contains synthetic inputs and ordered mirror/redirect arguments. Rust unit tests consume that same file, project the typed plans into bind order and compare them. Refresh scopes and stale redirect decisions have separate controls. Regenerate with the focused Vitest test's snapshot update only after inspecting incumbent changes.

The planner fixture returns an old slug, successful writes and no dependent rows. The companion `search-projection-document.test.ts` drives the real product-contents handler through a recording query port, supplies synthetic mirror rows and records `document-binds.ndjson`. Rust builds the content rows and compares all 35 item binds (including JSON bytes), category repair and term arguments. These are not database, cascade or replay proofs.
