# Discovery Product Alert list

This is a detached port of the signed-in `GET /api/marketplace/account/product-alerts` read. The caller must supply the resolved actor. The plan binds that actor's account and excludes deleted rows; it never takes these values from the request. The row mapper expects PostgreSQL decimal text and UTC Unix milliseconds and preserves the incumbent response shape.

Build the `list_parity` example with Cargo using this manifest and lockfile, set `DISCOVERY_PRODUCT_ALERT_LIST_PARITY_BINARY` to the absolute executable, and run `../product-alert-list-parity.test.ts` with the repository Vitest configuration. The fixture mounts the incumbent Hono route with an injected actor and a synthetic store. It compares the exact statement and bindings, authorization results, and parsed response, not independent database execution.

No native connector, role, app route, or fallback is installed. A disposable PostgreSQL comparison with a restricted reader and the actual driver's numeric and timestamp decoding is required before any integration.
