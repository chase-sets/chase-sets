# Discovery search request

Decode the raw URI query for item search and bulk cart preview. Scalars keep
the incumbent Hono lookup rules. Repeated filters and the `interpreted`
presence signal keep URLSearchParams behavior, including order and duplicates.
The parser fixes status to active and leaves pagination defaults and
validation to the retrieval layer. It does not read, rank, publish search
outcomes, or select either route.

Build the locked `request_parity` example and set
`DISCOVERY_SEARCH_REQUEST_PARITY_BINARY` to its absolute path when running
`../search-request-parity.test.ts`. The fixture mounts the actual incumbent
handlers and compares the inputs they pass to their services with Rust.
It does not prove retrieval or authorize switching traffic.

`SearchReadInput::prepare` converts the parsed values to the query planner's
typed inputs without JSON round-tripping. It keeps the raw freshness decision
and the observable cursor state separate from the effective planner request:
a rejected cursor drops its offset and requests totals, while a valid cursor
keeps the continuation. Retrieval still owns vocabulary, the read transaction,
and the result/fallback choice. No API route uses this adapter yet.

Build the locked `read_input_parity` example and set
`DISCOVERY_SEARCH_READ_INPUT_PARITY_BINARY` to compare this handoff against
the mounted incumbent route and its actual retrieval coordinator. The test
records the lexical request and whether first-page correction is reached;
any database query fails the fixture.

`read_search` joins the raw GET item-search query to native retrieval and
produces the public response, including the two stable identity hashes. It
hashes requested filters before retrieval changes them and leaves the raw
cursor for retrieval to classify. This is not a mounted route: the API host
still owns request context, lifetime, and the event-store capability. After
retrieval, `complete_item_search` prepares the same create-only session event
for a human actor with context. An anonymous or agent read, missing context,
or failed retrieval publishes nothing. Event-store errors leave a successful
search response unchanged. Bulk cart preview uses the decoder separately.

The read also returns the bounded part of the incumbent query signal on
success or classifiable failure: hashes, filter names, sort and cursor
classification, counts, and retrieval outcome. It has no log sink and does
not include raw text, filter values, or error details. The host still owns
timings, embedding-cache observations, correlation, and emission.

The locked `search_execution_parity` example compares this response boundary
with the mounted Hono route and incumbent runtime using the same recorded
database rows, including both hashes, optional cursor restart, and the SQL
and bindings. It needs neither a real database nor a provider.

For focused verification, pass `--execution` and the absolute path of the
freshly built example to `bounded-contexts/discovery/tests/search-parity-suite.mjs`.
This mode requires all execution cases to pass without skips, inherits no
database or provider settings, and does not replace the full Unit check.

The opt-in `../../read-model/search-lexical-postgres.db.test.ts` also uses
that example, with actual PostgreSQL rows from its marked disposable fixture.
It checks the complete search response for both a first page and a rejected
cursor, and independently executes the candidate reads only after the full
SQL and bindings match the mounted incumbent in the same read-only snapshot.
This does not prove a native driver, managed credentials, or deployment.
