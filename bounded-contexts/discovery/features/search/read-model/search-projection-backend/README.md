# Discovery search projection planner

Unwired. Decode the Catalog transport envelope into a `Plan` with a mirror identity, recorded time, typed write and refresh scope. The caller must supply the previous slug and category write outcome to resolve redirects. This crate does not build documents, execute SQL, walk cascades, reset tables, run subscriptions or own checkpoints.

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

## Differential check

The adjacent Vitest test invokes the real TypeScript handlers with a recording query port and checks the full handler roster. Its `handler-binds.ndjson` snapshot contains synthetic inputs and ordered mirror/redirect arguments. Rust unit tests consume that same file, project the typed plans into bind order and compare them. Refresh scopes and stale redirect decisions have separate controls. Regenerate with the focused Vitest test's snapshot update only after inspecting incumbent changes.

This proves neither database behavior nor document or cascade parity. The fixture returns an old slug, successful writes and no dependent rows; it excludes generated content text and downstream refresh writes.
