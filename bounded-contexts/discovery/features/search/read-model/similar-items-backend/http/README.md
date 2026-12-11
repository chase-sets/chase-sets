# Detached Discovery similar-items route

`detached_app` serves `GET /api/marketplace/items/{id}/similar`. A host can
instead pass its existing Corten app to `mount_similar_items`. Both accept the
same injected read, collation and explicit semantic-search setting. Neither
opens a connection, enables a driver, or installs a production route.

The route and the item page compile the same Discovery Hono segment decoder.
Query extraction gives the first literal `limit` precedence over encoded
spellings, decodes plus as space, and delegates decimal-prefix parsing and
clamping to the backend. The backend retains Hono's query-failure fallback
(e.g. missing source); errors returned by the backend produce a fixed JSON
500 without diagnostics.

For anonymous successes both routes' implementations of the similar-items
contract send `public, max-age=60, stale-while-revalidate=300`. Corten keeps
credentialed requests private. On misses and internal errors it supplies
`private, no-cache`, not an absent cache header; a POST to this GET-only
route returns Corten's 501 rather than the unhandled Hono 404. HEAD has the
GET status and cache policy but no body. Encoded static path aliases are not
part of the detached contract. Tests exercise the actual item-page handler
and a synthetic literal suggestions sibling, not a running host or database.
