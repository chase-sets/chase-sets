# Discovery lexical search paging

Plan lexical list ordering, cursor predicates and bindings, metadata reads and
next-cursor encoding. The plan distinguishes a valid continuation from both a
first page and a rejected cursor. An offset request does not emit a keyset cursor.
Selected-option prices and relevance require their own current cursor versions.

The caller owns the base filters, the list-only exact-identity query, the
transaction, and row projection. Append these bindings to the list only. Count
and facet reads never receive the keyset or exact-identity bindings.

Build the locked `paging_parity` example and set
`DISCOVERY_SEARCH_PAGING_PARITY_BINARY` to its absolute path when running
`../search-paging-parity.test.ts`. The fixture invokes the real incumbent query
builder through a recording database port and compares the attempted SQL, bind
values, metadata reads, and cursor returned from synthetic rows. It does not
execute SQL or authorize traffic.

The lexical compiler also assembles the complete list and optional count
statements from typed filters, prepared vocabulary terms, and the paging plan.
Filter values and user text stay in typed bindings. First-page category counts
keep prepared vocabulary and other filters but omit the selected categories,
protected list predicate, and paging bindings. The compiler does not compute the
vocabulary, the other facet queries, or any results outside SQL.

Build the locked `lexical_parity` example and set
`DISCOVERY_SEARCH_LEXICAL_PARITY_BINARY` when running
`../search-lexical-parity.test.ts`. It compares the full statements and
bindings against the incumbent's database calls, with no database execution.
Rust retains the expected parameter kinds for a future native adapter while
serializing the original value-only bindings for parity. The adapter must
confirm prepared parameter types, including the installed halfvec type, and
preserve exact decimal and timestamp input. This is not a driver encoder or
a native login proof.

The separate `../search-lexical-postgres.db.test.ts` proof is opt-in
(`DISCOVERY_LEXICAL_POSTGRES_PARITY=1`). Its dedicated disposable database and
role are both named `discovery_lexical_native_parity`. Set
`DISCOVERY_LEXICAL_PARITY_TEST_URL` to the fixture's password-bearing
`postgresql://` URL on `127.0.0.1` with an explicit port. Provision `vector`
and `pg_trgm` in `public` and a single row with
`marker = 'disposable-discovery-lexical-parity-v1'` in
`public.discovery_lexical_parity_fixture_guard` before running it. The test
refuses an existing fixture schema. Destroy the disposable database after use.

Run `node bounded-contexts/discovery/tests/search-parity-suite.mjs --postgres <absolute-paging-examples-dir> <absolute-request-examples-dir>`
from the repository root with the two fixture environment variables above.
Set `DISCOVERY_SEARCH_LEXICAL_PARITY_SHA256` and
`DISCOVERY_SEARCH_EXECUTION_PARITY_SHA256` to the respective SHA-256 digests
recorded after building the locked examples at the same candidate revision.
The runner snapshots both verified executables before launching and requires
the exact test to pass without skipping. The file's other test needs the native reader
and a login of its own, and is skipped here. The runner does not
provision the database or use a general database URL. The test compares list, total and
category-count statements, and checks complete first-page, cursor-restart,
emitted-cursor continuation, and structured point-lookup responses. The
point fixture seeds an active result and a draft with the same set/card key;
the draft must not appear and the read must not fall back to lexical search.
The continuation checks cover relevance ties, selected-price ties followed
by a null-price item, and newest order across a shared timestamp. Newest
uses both the timestamp and the item ID at the page boundary. This fixture
uses millisecond-aligned timestamps, matching the incumbent Date boundary.
It validates every candidate statement and its bindings against
the incumbent before replaying in the same read-only snapshot. This proves
the emitted statements and response against PostgreSQL rows through the test
port, not a native connection, grant, or deploy.

`VisibleRows` trims the list to its visible page and encodes the cursor
before enrichment. Its visible IDs drive the optional bound market-summary
query. The resulting items preserve the incumbent row fields except for its
internal ordering columns, with a null summary for unmatched rows. Assembly
preserves independently read category counts in SQL order on the first page
and returns an empty array on continuations or when facets are suppressed.
The higher-level read composes this page with the separate facet pipeline.

Build the locked `lexical_page_parity` example and set
`DISCOVERY_SEARCH_LEXICAL_PAGE_PARITY_BINARY` when running
`../search-lexical-page-parity.test.ts`. The comparator drives the incumbent
and the Rust example with the same driver-shaped rows, compares the planned
summary statement and bindings, and checks the assembled items, total, and
exact cursor bytes. It uses no database or provider.

`compile_structured_lookup` prepares the first-page set-code and collector-number
point read. It keeps ordinary filters but does not carry over the lexical
predicate, requested ordering, lookahead, or offset. A valid continuation skips
this read; a rejected cursor restarts. A point miss still falls back to lexical
retrieval. `read_structured_page` executes that plan through the caller's read
port and enriches only the point rows, preserving their SQL order. It counts
category slugs on those rows, returns a total without a separate count query,
and returns neither facets nor a cursor. A miss leaves lexical retrieval in
charge; a read failure propagates.

Build the locked `structured_lookup_parity` example and set
`DISCOVERY_SEARCH_STRUCTURED_LOOKUP_PARITY_BINARY` for
`../structured-lookup-parity.test.ts`. The fixture compares candidate SQL and
bindings with the real incumbent retrieval path on a recording port, and
checks the incumbent's exact-hit and fallback behavior without accessing a
database or provider.

Build the locked `search_execution_parity` example from `../../api/search-request` for
`../search-execution-parity.test.ts` to compare the complete lexical and
structured pages, including market hydration, through the recording port.
`read_initial_page` composes these reads and reports the resulting mode and
lexical count. Only a successful lexical page fires the initial zero-result
observation; recovery must not fire it again. `lexical::retrieve::retrieve_search`
composes native text preparation, the initial read, interpretation and correction,
and optional rescue through typed ports. The recording fixture exercises the
combined boundary, including restarted cursors, raw offsets and failures. The
caller still owns the vocabulary source, embedding, collation and database execution.
In the mounted response fixture, supplying `0.1` and supplying its widened
binary `real` value yield different relevance cursor bytes. The future native
row decoder must preserve the incumbent rank representation, not simply widen
an `f32`; verify that with real PostgreSQL rows and emitted cursor equality.

The lexical read port defaults to the incumbent statement. An adapter using
binary PostgreSQL results can opt in to `LexicalRankTransport::PostgresText`
to return the server's text representation of the relevance rank to the
lexical read. It decodes the text once into the incumbent JSON number used
for both the item rank and cursor. Widening a binary `real` to an `f64`
changes both. Ordering, cursor predicates and bindings still use the numeric
rank. Disposable PostgreSQL parity must confirm that the adapter and incumbent
use equivalent float output settings and produce the same cursors before any
selection.

The disposable lexical DB fixture exercises this opt-in across first and
continuation pages, checks the only allowed SQL changes against the mounted
Hono route, and replays the actual text ranks into the Rust cursor codec.
It does not validate a native connection or grant authority.

Build the locked `search_text_parity` example for `../search-text-parity.test.ts`.
It compares the original-query and correction expressions, set-code lookup
SQL and bindings, protected tokens and interpretation keys against the
incumbent using a recording database port. The search execution example also
compares the scoped active Catalog option read and decodes the returned option
code, label and numeric grade in Rust. The pinned normalization tables use
Unicode 17. Run
`node generate-text-unicode17.mjs --check` using the incumbent Node runtime to
verify the character classes and case mappings.

`lexical::semantic` plans the optional rescue read after structured lookup and
lexical recovery. It keeps category, market, and other explicit filters but
does not apply the lexical text or cursor predicate to the vector query. Rescue
keeps the lexical rows and metadata, appends only new-to-lexical rows in vector
order, and clears the cursor only if rows were appended.

Build the locked `semantic_rescue_parity` example and set
`DISCOVERY_SEARCH_SEMANTIC_RESCUE_PARITY_BINARY` for
`../search-semantic-rescue-parity.test.ts`. This fixture runs the incumbent
retrieval function and captures its real vector and summary statements through
a recording database port. Its lexical rows, provider replies, and database
rows are synthetic; no SQL or provider calls are made. The candidate does not
provide an embedding client, a database executor, or a served route.

`lexical::correction` consumes classified and normalized tokens. It emits the
fixed bound term lookup, shares a three-lookup budget between attempts, and
assembles the corrected and protected predicates. The caller supplies phrase
rendering for the incumbent's Unicode and CJK normalization rules.
`read_corrected_page` uses the caller's restricted term and lexical read port.
It returns at most 50 visible items for an eligible first-page correction,
hydrates only those items, and does not carry a cursor, count query or facets.
The execution comparator runs this read against the incumbent's full corrected
page path. After initial retrieval, `lexical::recovery::try_recover_page`
does one interpreted reread if the fresh relevance search is empty and
unmarked, then tries bounded correction for the remainder or the original
text. On fallback it keeps only the original filters and reuses the same
term budget. The read port supplies active Catalog vocabulary and the caller
supplies classifier and phrase preparation. Semantic rescue is still a
separate stage and must see only the original query.

Build the locked `search_correction_parity` example and set
`DISCOVERY_SEARCH_CORRECTION_PARITY_BINARY` for
`../search-correction-parity.test.ts`. The fixture compares the incumbent
predicates and term-lookup sequence with Rust for synthetic term rows. It
does not port the normalizer, execute those reads, or select a served route.
