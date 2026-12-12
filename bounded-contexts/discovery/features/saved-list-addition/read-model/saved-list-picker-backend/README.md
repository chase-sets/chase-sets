# Discovery recent Saved Lists read

The query and wire mapper mirror the production picker read, including its
fixed eight-row limit, account parameter, active filter, and tie order.
The timestamp input is the PostgreSQL binary `timestamptz` microsecond value.
The mapper matches the incumbent's PostgreSQL text-to-JSON behavior for UTC
timestamps.

This crate does not open a connection, authenticate a request, or select a
serving route. The opt-in case in `saved-list-picker-freshness.db.test.ts`
compares the Rust result to the actual mounted Hono picker on a disposable
fixture. Set `DISCOVERY_SAVED_LIST_PICKER_PARITY_BINARY` to the absolute path
of the compiled `picker_parity` example when running that case, with
`TEST_DATABASE_URL` pointed at a fresh loopback-only PostgreSQL fixture
with a nondefault port, fixture role and database both named `discovery_picker_parity`,
and a random 64-hex password. Before setup, the empty PG18 base database must carry
an external comment of `saved-list-picker-parity:<nonce>` matching the fresh
64-hex `DISCOVERY_SAVED_LIST_PICKER_PARITY_NONCE`. The test
executes only the exact fixed Rust statement and returns real PostgreSQL rows
through the existing test pool; it is not proof of native database authority
or native timestamp decoding.

The test mounts the Rust reader inside the incumbent Hono route and exact
receipt middleware. It requires no Rust read before authentication or
projection release, and compares the first released read with the incumbent.
This is evidence for keeping that middleware in a future handoff, not for a
standalone Corten route or any serving change.
