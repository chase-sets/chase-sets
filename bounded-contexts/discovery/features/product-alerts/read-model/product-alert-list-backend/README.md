# Discovery Product Alert list

This is a detached port of the signed-in `GET /api/marketplace/account/product-alerts` read. The caller must supply the resolved actor. The plan binds that actor's account and excludes deleted rows; it never takes these values from the request. The row mapper expects PostgreSQL decimal text and UTC Unix milliseconds and preserves the incumbent response shape.

Build the `list_parity` example with Cargo using this manifest and lockfile, set `DISCOVERY_PRODUCT_ALERT_LIST_PARITY_BINARY` to the absolute executable, and run `../product-alert-list-parity.test.ts` with the repository Vitest configuration. The fixture mounts the incumbent Hono route with an injected actor and a synthetic store. It compares the exact statement and bindings, authorization results, and parsed response, not independent database execution.

With the same binary opt-in, `../product-alert-list-parity.db.test.ts` uses the repository's loopback disposable database to execute the exact Rust-emitted SELECT and compare real rows against Hono. Run it only with an authorized disposable `TEST_DATABASE_URL`; the test fails if the binary opt-in is set without that fixture. The fixture uses the existing TypeScript test database client, not a Rust connector.

No native connector, role, app route, or fallback is installed. Native restricted-reader privileges and the Rust driver's numeric and timestamp decoding still need proof before integration.
